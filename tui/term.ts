/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Terminal I/O: puts /dev/tty in raw mode while stdin supplies the patch, manages alternate screen,
// mouse, and paste modes, probes background color, kitty keyboard/graphics protocols, and cell
// size, writes incremental frames inside synchronized updates, and restores terminal state on exit.
import { closeSync, openSync, writeSync } from 'node:fs'
import tty from 'node:tty'
import { match } from 'ts-pattern'
import { sgr, type Grid } from './grid.ts'
import { InputParser, type Input } from './input.ts'
import { themeOf, type ThemeName } from './theme.ts'

const ENTER = '\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[?2004h'
const MODES_OFF = '\x1b[?2004l\x1b[?1006l\x1b[?1002l\x1b[?1000l'
const LEAVE = MODES_OFF + '\x1b[?25h\x1b[?1049l'
/** Queries kitty keyboard flags, kitty graphics support, cell size, and DA1. Every terminal answers
 * DA1, so receiving it first means earlier queries are unsupported. */
export const QUERIES = '\x1b[?u\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\\x1b[16t\x1b[c'
/** Queries terminal background color (OSC 11) followed by DA1 as a sentinel. Sent immediately on
 * open so the reply arrives before the first frame. */
export const BACKGROUND = '\x1b]11;?\x1b\\\x1b[c'
const KITTY_KEYS_ON = '\x1b[>1u'
const KITTY_KEYS_OFF = '\x1b[<u'

/** Writes all of `s` to `fd`, retrying on EAGAIN when the descriptor is non-blocking. */
export function writeAll(s: string | Uint8Array, fd = 1) {
  const buf = typeof s === 'string' ? Buffer.from(s) : s
  for (let off = 0; off < buf.length;) {
    try {
      off += writeSync(fd, buf, off)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EAGAIN') throw e
    }
  }
}

/** Encodes the cell diff from `prev` to `next` as ANSI sequences (cursor moves, SGR styles, and OSC
 * 8 links) wrapped in a synchronized update. */
export function frameBytes(prev: Grid | undefined, next: Grid): string {
  const same =
    prev && prev.width === next.width && prev.height === next.height ? prev : undefined
  let out = same ? '' : '\x1b[0m\x1b[2J'
  let at = -1
  let style = ''
  for (let i = 0; i < next.ch.length; i++) {
    const ch = next.ch[i]
    if (ch === '') continue
    if (
      same &&
      same.ch[i] === ch &&
      same.fg[i] === next.fg[i] &&
      same.bg[i] === next.bg[i] &&
      same.attr[i] === next.attr[i]
    )
      continue
    // Reposition explicitly at column 0 of each row so width mismatches in one row do not shift
    // subsequent rows.
    if (at !== i || i % next.width === 0)
      out += `\x1b[${Math.floor(i / next.width) + 1};${(i % next.width) + 1}H`
    const s = sgr(next.fg[i]!, next.bg[i]!, next.attr[i]!)
    if (s !== style) out += style = s
    out += ch
    at = i + (next.ch[i + 1] === '' && (i + 1) % next.width ? 2 : 1)
  }
  return out && `\x1b[?2026h${out}\x1b[0m\x1b[?2026l`
}

export class Terminal {
  input: tty.ReadStream
  kittyKeys = false
  graphics = false
  /** Cell size in pixels, set after the terminal responds to the cell-size query. */
  cell?: [number, number]
  /** Detected terminal background theme, set after the OSC 11 response. */
  background?: ThemeName
  #last?: Grid
  #on = false
  #suspends = 0
  #parser = new InputParser()
  #onInput?: (events: Input[]) => void
  /** Count of DA1 replies received: 1 ends the background probe, 2 ends capability probes. */
  #attributes = 0
  #asked = Promise.withResolvers<undefined>()
  /** Resolves once the terminal has answered the background query. */
  readonly answered = this.#asked.promise
  /** Input queued before `start` enters the alternate screen. */
  #typed: Input[] = []

  /** Opens /dev/tty in raw mode immediately so early keystrokes are not echoed. */
  constructor() {
    let fd: number
    try {
      fd = openSync('/dev/tty', 'r')
    } catch {
      fd = 0
    }
    this.input = new tty.ReadStream(fd)
    this.input.setRawMode(true)
    // Start reading immediately: in raw mode ctrl-c arrives as a byte instead of SIGINT. A slow
    // patch (such as a long `git log -p`) may delay `start()`. Forwarding ctrl-c as SIGINT stops
    // the whole pipeline.
    this.input.setEncoding('utf8')
    this.input.on('data', this.#read)
    writeAll(BACKGROUND)
    const quit = (code: number) => () => {
      this.restore()
      process.exit(code)
    }
    // Exit if the terminal stream closes or errors.
    this.input.on('end', quit(129))
    this.input.on('error', quit(129))
    process.on('SIGHUP', quit(129))
    process.on('SIGINT', () => {
      if (!this.#suspends) quit(130)()
    })
    process.on('SIGTERM', quit(143))
    process.on('exit', () => this.restore())
    process.on('uncaughtException', (e) => {
      this.restore()
      process.stderr.write(`skepsis: ${e.stack ?? e}\n`)
      process.exit(70)
    })
  }

  get size(): [number, number] {
    return [process.stdout.columns || 80, process.stdout.rows || 24]
  }

  /** Enters the alternate screen, enables mouse and paste reporting, sends capability queries, and
   * delivers buffered and future input (excluding terminal replies) to `onInput`. */
  start(onInput: (events: Input[]) => void) {
    this.#on = true
    writeAll(ENTER + QUERIES)
    this.#onInput = onInput
    if (this.#typed.length) onInput(this.#typed.splice(0))
  }

  /** Wait until the terminal has answered the background query, or `ms` have passed. */
  asked(ms: number): Promise<unknown> {
    return Promise.race([
      this.answered,
      new Promise<void>((done) => setTimeout(done, ms).unref()),
    ])
  }

  #read = (s: string) => {
    const events = this.#parser.feed(s).filter((e) => {
      if (e.type === 'reply') this.#reply(e.kind, e.value)
      return e.type !== 'reply'
    })
    if (this.#onInput) this.#onInput(events)
    else if (events.some((e) => e.type === 'key' && e.name === 'ctrl-c'))
      process.kill(0, 'SIGINT')
    else this.#typed.push(...events)
  }

  /** Records what a reply to the queries says. */
  #reply(kind: Extract<Input, { type: 'reply' }>['kind'], value: number[]) {
    match(kind)
      .with('kitty-keys', () => {
        if (!this.kittyKeys) {
          this.kittyKeys = true
          writeAll(KITTY_KEYS_ON)
        }
      })
      .with('graphics', () => {
        if (this.#attributes < 2) this.graphics = value[0] === 1
      })
      .with('cell-size', () => {
        if (value[0]! > 0 && value[1]! > 0) this.cell = [value[1]!, value[0]!]
      })
      .with('background', () => {
        this.background = themeOf(value)
      })
      .with('attributes', () => {
        if (++this.#attributes === 1) this.#asked.resolve(undefined)
      })
      .exhaustive()
  }

  /** Re-queries terminal cell pixel dimensions (for example, after a resize). */
  askCellSize() {
    writeAll('\x1b[16t')
  }

  /** Writes `before` (such as image or clipboard escapes) followed by the change from the last
   * frame. */
  draw(grid: Grid, before = '') {
    const out = before + frameBytes(this.#last, grid)
    this.#last = grid
    if (out) writeAll(out)
  }

  /** Clears the cached frame so the next draw redraws the entire screen. */
  invalidate() {
    this.#last = undefined
  }

  /** Turns off mouse and paste reporting, kitty keys, and raw mode, calls `run` with a blocking
   * descriptor for the terminal, then puts the terminal back as `start` left it. The next draw
   * redraws the entire screen. The alternate screen stays up with the last frame on it, so there is
   * no flash of the normal screen while an editor starts. */
  suspend<T>(run: (fd: number) => T): T {
    // A fresh descriptor, since libuv can leave the one it reads non-blocking, which breaks a
    // child that expects blocking reads.
    const fd = openSync('/dev/tty', 'r+')
    writeAll((this.kittyKeys ? KITTY_KEYS_OFF : '') + MODES_OFF)
    this.input.setRawMode(false)
    this.#suspends++
    try {
      return run(fd)
    } finally {
      closeSync(fd)
      // An editor leaves the alternate screen when it exits, so enter it again.
      writeAll(ENTER + (this.kittyKeys ? KITTY_KEYS_ON : ''))
      this.input.setRawMode(true)
      this.#last = undefined
      // While the child runs in cooked mode, ctrl-c sends SIGINT to the whole foreground process
      // group. Libuv only drains the signal pipe in the next poll phase after run() returns, so
      // keep ignoring SIGINT until after that poll turn.
      setImmediate(() => setImmediate(() => this.#suspends--))
    }
  }

  /** Leaves the alternate screen, disables mouse/paste reporting and raw mode, and optionally
   * writes `after` to the normal screen. Idempotent and safe if the terminal is already closed. */
  restore(after = '') {
    try {
      if (this.#on) writeAll((this.kittyKeys ? KITTY_KEYS_OFF : '') + LEAVE + after)
    } catch {}
    this.#on = false
    try {
      this.input.setRawMode(false)
    } catch {}
  }
}
