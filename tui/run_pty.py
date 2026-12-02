#!/usr/bin/env python3
#
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, you can obtain one at https://mozilla.org/MPL/2.0/.
#
# Copyright Oxide Computer Company
"""Run a command in a pseudo-terminal with a patch piped to its stdin, play a script of steps, and
print what it wrote as JSON: {"output": <base64>, "exit": <wait status or null>, "alive": bool}.

    run_pty.py ROWS COLS PATCH STEPS_JSON -- COMMAND...

With PATCH empty, stdin is the terminal.

Steps: ["write", text], ["sleep", seconds], ["signal", "TERM"], ["resize", rows, cols],
["answer", background] (reply from now on to the queries a kitty-like terminal answers, from the
start as the first step, and with a background such as "rgb:ffff/ffff/ffff", to OSC 11 too),
["close"] (close the pty's master side, as a terminal window closing does), ["wait", seconds] (for
the exit).
"""
import base64, fcntl, json, os, pty, select, signal, struct, sys, termios, time

REPLIES = [
    (b"\x1b[?u", b"\x1b[?0u"),
    (b"\x1b_Gi=31,", b"\x1b_Gi=31;OK\x1b\\"),
    (b"\x1b[16t", b"\x1b[6;16;8t"),
    # OSC 11 background query, answered only when the answer step supplies a color.
    (b"\x1b]11;?\x1b\\", None),
    (b"\x1b[c", b"\x1b[?62;c"),
]


def main():
    rows, cols, patch, steps = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3], json.loads(sys.argv[4])
    argv = sys.argv[sys.argv.index("--") + 1:]
    pid, fd = pty.fork()
    if pid == 0:
        fcntl.ioctl(1, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, cols * 8, rows * 16))
        if patch:
            r, w = os.pipe()
            if os.fork() == 0:
                os.close(r)
                data = open(patch, "rb").read()
                while data:
                    data = data[os.write(w, data):]
                os._exit(0)
            os.close(w)
            os.dup2(r, 0)
            os.close(r)
        os.execvp(argv[0], argv)
    out = bytearray()
    answer = False
    background = None
    answered = 0
    status = None
    closed = False

    def reply():
        nonlocal answered
        if not answer:
            return
        start = answered
        for q, a in REPLIES:
            a = a or (background and b"\x1b]11;" + background.encode() + b"\x1b\\")
            if not a:
                continue
            at = out.find(q, start)
            while at >= 0:
                os.write(fd, a)
                answered = max(answered, at + len(q))
                at = out.find(q, at + len(q))

    def pump(seconds):
        end = time.monotonic() + seconds
        while not closed:
            left = end - time.monotonic()
            if left <= 0 or not select.select([fd], [], [], left)[0]:
                return
            try:
                chunk = os.read(fd, 1 << 16)
            except OSError:
                return
            if not chunk:
                return
            out.extend(chunk)
            reply()

    if steps and steps[0][0] == "answer":
        answer, background = True, (steps.pop(0) + [None])[1]
    pump(1.5)
    for step in steps:
        kind = step[0]
        if kind == "write":
            os.write(fd, step[1].encode())
            pump(0.3)
        elif kind == "sleep":
            pump(step[1])
        elif kind == "answer":
            answer, background = True, (step + [None])[1]
            reply()
            pump(0.3)
        elif kind == "signal":
            os.kill(pid, getattr(signal, "SIG" + step[1]))
            pump(0.5)
        elif kind == "resize":
            fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", step[1], step[2], step[2] * 8, step[1] * 16))
            os.kill(pid, signal.SIGWINCH)
            pump(0.5)
        elif kind == "close":
            os.close(fd)
            closed = True
        elif kind == "wait":
            end = time.monotonic() + step[1]
            while time.monotonic() < end:
                done, st = os.waitpid(pid, os.WNOHANG)
                if done:
                    status = st
                    break
                if not closed:
                    pump(0.05)
                else:
                    time.sleep(0.05)
    if status is None:
        done, st = os.waitpid(pid, os.WNOHANG)
        if done:
            status = st
    if not closed:
        pump(0.3)
        if status is None:
            done, st = os.waitpid(pid, os.WNOHANG)
            if done:
                status = st
    alive = status is None
    if alive:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
    print(json.dumps({"output": base64.b64encode(bytes(out)).decode(), "exit": status, "alive": alive}))


main()
