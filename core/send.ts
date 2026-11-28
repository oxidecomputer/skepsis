/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// --send: pipe a review comment to a user-supplied shell command. The JSON on
// the command's stdin is a public contract (see the README): fields can be
// added, but removing or changing one is a major version.

import { spawn } from 'node:child_process'
import type { CodeRun, DiffArgs, LineChange, SendInput } from '../shared/types.ts'
import { displayCommand } from './displayCommand.ts'

/** Payload piped to the --send command: the comment plus diff metadata. */
export interface SendPayload extends SendInput {
  version: 1
  /** The directory skepsis runs in, which is also the command's cwd */
  root: string
  diff: {
    /** The diff command, as the page shows it */
    command: string
    /** Whether the diff ends at the working copy */
    toWorkingCopy: boolean
  }
  /** All of the above as plain text, for consumers that just want a message */
  prompt: string
}

export type { SendInput }

/** Builds the --send payload. `diffSource` is null when the TUI read a patch
 *  from stdin without knowing the producing command, which is recorded as
 *  `stdin` (matching jjr). */
export function buildPayload(
  diffSource: DiffArgs | null,
  root: string,
  input: SendInput,
): SendPayload {
  const base = {
    version: 1 as const,
    root,
    diff: {
      command: diffSource ? displayCommand(diffSource) : 'stdin',
      toWorkingCopy: diffSource?.toWorkingCopy ?? false,
    },
    file: input.file,
    side: input.side,
    lines: input.lines,
    columns: input.columns,
    code: input.code,
    changes: input.changes,
    blob: input.blob,
    text: input.text,
  }
  return { ...base, prompt: renderPrompt(base) }
}

/** A fence one backtick longer than any run of backticks in `code`. */
function fence(code: string): string {
  const longest = Math.max(0, ...(code.match(/`+/g) ?? []).map((run) => run.length))
  return '`'.repeat(Math.max(3, longest + 1))
}

/** Where the selected text starts and ends, as start-of-text and end-of-text
 *  marks put into the excerpt. */
const MARKS = ['⟦', '⟧'] as const

/** `code` with `columns` marked: the start in line `lines[0]` and the end in
 *  `lines[1]`. Null when the excerpt doesn't hold both lines. */
function markExcerpt(
  code: CodeRun[],
  lines: [number, number],
  columns: [number, number],
): CodeRun[] | null {
  const runs = code.map((run) => ({ ...run, rows: run.text.split('\n') }))
  const points = [0, 1].map((i) => {
    const run = runs.find((r) => lines[i]! >= r.lines[0] && lines[i]! <= r.lines[1])
    return run && { run, row: lines[i]! - run.lines[0] }
  })
  if (!points[0] || !points[1]) return null
  // The end first, so a start on the same row keeps its column
  for (const i of [1, 0]) {
    const { run, row } = points[i]!
    const text = run.rows[row]!
    const col = Math.min(columns[i]!, text.length)
    run.rows[row] = text.slice(0, col) + MARKS[i] + text.slice(col)
  }
  return runs.map(({ lines: range, rows }) => ({ lines: range, text: rows.join('\n') }))
}

/** `Old line 2`, or `new lines 4–6` */
const span = (which: string, [a, b]: [number, number]) =>
  a === b ? `${which} line ${a}` : `${which} lines ${a}–${b}`

const were = ([a, b]: [number, number]) => (a === b ? 'was' : 'were')

/** Formats a change heading such as `Old line 2 became new lines 2–3`. */
function changeSummary({ deletions, additions, diff }: LineChange) {
  if (deletions && additions)
    return `${span('Old', deletions)} became ${span('new', additions)}`
  // Removed lines with no numbers, as in a merge's combined diff.
  if (additions && /^-/m.test(diff)) return `Removed lines became ${span('new', additions)}`
  if (additions) return `${span('New', additions)} ${were(additions)} added`
  return `${span('Old', deletions!)} ${were(deletions!)} removed`
}

export function renderPrompt(p: Omit<SendPayload, 'prompt'>): string {
  const command = `\`${p.diff.command}\``
  if (p.file === null) return `Review comment on ${command}:\n\n${p.text}`
  const where = !p.lines
    ? ''
    : p.lines[0] === p.lines[1]
      ? `, line ${p.lines[0]}`
      : `, lines ${p.lines[0]}–${p.lines[1]}`
  const side = p.side === 'deletions' ? 'old side' : 'new side'
  const head = `Review comment on ${p.file}${where} (${side} of ${command})`
  if (!p.code) return `${head}:\n\n${p.text}`
  const ranges = p.code.map(({ lines: [first, last] }) =>
    first === last ? `line ${first}` : `lines ${first}–${last}`,
  )
  const marked = p.lines && p.columns && markExcerpt(p.code, p.lines, p.columns)
  const on = marked ? `, on the text between ${MARKS[0]} and ${MARKS[1]}` : ''
  const excerpts = (marked ?? p.code).map(({ text }) => {
    const f = fence(text)
    return `${f}\n${text}\n${f}`
  })
  const changes = (p.changes ?? []).map((c) => {
    // Pure additions on the new side (or pure deletions on the old side) are already shown in
    // `code`, so repeating the diff block would duplicate the excerpt.
    const redundant =
      (p.side === 'additions' && !c.deletions && c.additions && !/^-/m.test(c.diff)) ||
      (p.side === 'deletions' && c.deletions && !c.additions)
    if (redundant) return `${changeSummary(c)}.`
    const f = fence(c.diff)
    return `${changeSummary(c)}:\n\n${f}diff\n${c.diff}\n${f}`
  })
  return [
    `${head}${on}, in ${ranges.join(' and ')}:`,
    ...excerpts,
    ...changes,
    p.text,
  ].join('\n\n')
}

/** On failure, `error` holds stderr or the exit status. When stderr is empty, `output` holds stdout
 *  since some commands report errors there. */
export type SendResult =
  | { ok: true; output: string }
  | { ok: false; error: string; output?: string }

export interface RunOptions {
  /** Added to skepsis's own environment */
  env: Record<string, string>
  cwd: string
  timeoutMs?: number
  /** Per stream, in bytes */
  maxOutput?: number
}

/** Serializes `send` calls in invocation order so rapid sends cannot arrive out
 *  of order. Each call starts after the previous one settles, regardless of
 *  whether it succeeded. */
export function oneAtATime(
  send: (payload: SendPayload) => Promise<SendResult>,
): (payload: SendPayload) => Promise<SendResult> {
  let queue: Promise<unknown> = Promise.resolve()
  return (payload) => {
    const run = () => send(payload)
    const result = queue.then(run, run)
    queue = result
    return result
  }
}

const TIMEOUT_MS = 10_000
const MAX_OUTPUT = 64 * 1024

/** Run `sh -c command` with the payload as JSON on stdin. Exit 0 is success;
 *  anything else, or running past the timeout, is an error. */
export function runSend(
  command: string,
  payload: SendPayload,
  { env, cwd, timeoutMs = TIMEOUT_MS, maxOutput = MAX_OUTPUT }: RunOptions,
): Promise<SendResult> {
  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', command], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      // Its own process group, so the timeout kills what it started too
      // (`sleep` under `sh -c`, the far end of a pipe).
      detached: true,
    })
    const collect = (stream: NodeJS.ReadableStream) => {
      const chunks: Buffer[] = []
      let size = 0
      stream.on('data', (chunk: Buffer) => {
        if (size >= maxOutput) return
        chunks.push(chunk.subarray(0, maxOutput - size))
        size += chunk.length
      })
      return () => Buffer.concat(chunks).toString('utf8').trim()
    }
    const stdout = collect(child.stdout)
    const stderr = collect(child.stderr)

    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }, timeoutMs)

    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ ok: false, error: err.message })
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (timedOut) {
        resolve({
          ok: false,
          error: `--send command timed out after ${timeoutMs / 1000} s`,
        })
      } else if (code === 0) {
        resolve({ ok: true, output: stdout() })
      } else {
        const status = signal ? `was killed (${signal})` : `exited with ${code}`
        const error = stderr()
        resolve(
          error
            ? { ok: false, error }
            : {
                ok: false,
                error: `--send command ${status}`,
                output: stdout() || undefined,
              },
        )
      }
    })
    // A command that never reads stdin (`true`) closes the pipe early; that's
    // its business, not an error.
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(payload) + '\n')
  })
}

/** What a host application passes for `send`. `signal` aborts when the send
 *  times out. The timeout only ends the wait: a function that ignores the
 *  signal keeps running, and what it delivers late can arrive after the next
 *  send. Pass the signal on (to `fetch`, say) where delivery can be
 *  cancelled */
export type SendFunction = (
  payload: SendPayload,
  signal: AbortSignal,
) => void | Promise<void>

/** Call a host's send function, with runSend's timeout and a throw as the
 *  error */
export async function callSend(
  fn: SendFunction,
  payload: SendPayload,
  timeoutMs = TIMEOUT_MS,
): Promise<SendResult> {
  const signal = AbortSignal.timeout(timeoutMs)
  // Settles the send at the timeout even when the function ignores the signal
  const timedOut = new Promise<never>((_, reject) =>
    signal.addEventListener(
      'abort',
      () => reject(new Error(`send timed out after ${timeoutMs / 1000} s`)),
      { once: true },
    ),
  )
  try {
    // Called from a promise, so a synchronous throw joins the race as a
    // rejection. Thrown here instead, it would skip the race and leave
    // timedOut's rejection with nothing to handle it.
    const called = Promise.resolve().then(() => fn(payload, signal))
    await Promise.race([called, timedOut])
    return { ok: true, output: '' }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
