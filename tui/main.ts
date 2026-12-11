/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Entry point for --tui, imported by cli.ts. Reads the patch from stdin when invoked as a pager
// (`jj diff --git | skepsis --tui`), or runs the diff selected by CLI flags. When stdout is not a
// terminal, writes the raw patch and skips loading the rest of the TUI. Otherwise it delegates to
// pager.ts.
import { appendFileSync } from 'node:fs'
import type { DiffSource } from '../shared/types.ts'

export interface TuiOptions {
  /** The diff to run, or the patch to show */
  diffSource: DiffSource
  /** Whether skepsis is acting as a pager: stdin is not a terminal and no flag or path chose the
   * diff. A pager passes input that isn't a patch through unchanged and inspects its parent
   * process for the diff command. */
  pager: boolean
  cwd: string
  /** --send */
  send: string | null
  /** --edit-cmd, or the default editor command */
  edit: string
  /** --tab-size */
  tabSize: number
  /** --raw-comments */
  rawComments: boolean
  /** Poll for changes when the diff ends at the working copy or is a patch file (disabled by
   * --no-poll). */
  poll: boolean
}

/** SKEPSIS_TRACE=<file>: startup marks, in ms since the process started, appended at exit. */
const trace = process.env['SKEPSIS_TRACE']
const marks: string[] = []
export const mark = (name: string) => {
  if (trace) marks.push(`${name} ${performance.now().toFixed(1)}`)
}
if (trace) process.on('exit', () => appendFileSync(trace, marks.join(' ') + '\n'))

export async function runTui(opts: TuiOptions) {
  mark('start')
  if (process.stdout.isTTY) {
    const { run } = await import('./pager.ts')
    return run(opts, mark)
  }
  if (opts.pager) return void process.stdin.pipe(process.stdout)
  const { getDiff } = await import('../core/diff.ts')
  process.stdout.write((await getDiff(opts.diffSource, opts.cwd)).patch)
}
