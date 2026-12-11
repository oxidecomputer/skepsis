/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Runs the pager in a real pseudo-terminal via run_pty.py and inspects the resulting screen with
// headless xterm. Skipped in sandboxes where no pty can be opened.
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import xterm from '@xterm/headless'

const here = fileURLToPath(new URL('.', import.meta.url))
export const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
/** Isolated HOME directory so pty runs do not read real user marks or settings. */
let home: string | undefined
const ptyHome = () => (home ??= mkdtempSync(join(tmpdir(), 'skepsis-pty-home-')))

export type Step =
  | ['write', string]
  | ['sleep', number]
  | ['signal', string]
  | ['resize', number, number]
  | ['answer']
  | ['answer', string]
  | ['close']
  | ['wait', number]

export interface Run {
  raw: string
  exit: number | null
  alive: boolean
  screen: string[]
}

export function canPty(): boolean {
  try {
    execFileSync('python3', ['-c', 'import pty,os; m,s=pty.openpty()'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** Runs the CLI in a pty with the file `patch` piped to stdin, or with stdin the terminal when
 * `patch` is empty, and plays `steps`. */
export async function runPty(
  patch: string,
  steps: Step[],
  opts: {
    rows?: number
    cols?: number
    args?: string[]
    /** Override command to execute instead of `node dist/cli.js --tui`, such as jj running it as
     * its pager. */
    command?: string[]
    env?: Record<string, string>
    cwd?: string
  } = {},
): Promise<Run> {
  const rows = opts.rows ?? 30
  const cols = opts.cols ?? 100
  const out = execFileSync(
    'python3',
    [
      `${here}run_pty.py`,
      String(rows),
      String(cols),
      patch,
      JSON.stringify(steps),
      '--',
      ...(opts.command ?? ['node', CLI, '--tui', ...(opts.args ?? [])]),
    ],
    {
      env: {
        ...process.env,
        SKEPSIS_RAW_COMMENTS: undefined,
        HOME: ptyHome(),
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        ...opts.env,
      },
      cwd: opts.cwd,
      maxBuffer: 1 << 28,
    },
  )
  const res = JSON.parse(out.toString())
  const raw = Buffer.from(res.output, 'base64').toString('utf8')
  return { raw, exit: res.exit, alive: res.alive, screen: await screenOf(raw, rows, cols) }
}

/** Renders `raw` terminal output into `rows` × `cols` plain-text screen lines. */
export async function screenOf(raw: string, rows: number, cols: number): Promise<string[]> {
  const b = await bufferOf(raw, rows, cols)
  return Array.from(
    { length: rows },
    (_, y) => b.getLine(b.viewportY + y)?.translateToString(true) ?? '',
  )
}

/** Returns the 0xRRGGBB foreground (or background when `bg` is true) color of the first character
 * of `text` after rendering `raw`. */
export async function colorOf(
  raw: string,
  rows: number,
  cols: number,
  text: string,
  bg = false,
) {
  const b = await bufferOf(raw, rows, cols)
  for (let y = 0; y < rows; y++) {
    const line = b.getLine(b.viewportY + y)
    const x = line?.translateToString(true).indexOf(text) ?? -1
    if (x >= 0) return bg ? line!.getCell(x)!.getBgColor() : line!.getCell(x)!.getFgColor()
  }
  return undefined
}

function bufferOf(raw: string, rows: number, cols: number) {
  const t = new xterm.Terminal({ rows, cols, allowProposedApi: true })
  return new Promise<xterm.IBuffer>((resolve) =>
    t.write(raw, () => resolve(t.buffer.active)),
  )
}
