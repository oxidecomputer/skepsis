/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { expect, it } from 'vitest'
import { buildDiffSource } from '../core/diffSource.ts'
import { commandLine, jjFlags } from './source.ts'

const diffOf = (argv: string[]) => {
  const flags = jjFlags(argv)
  if (!flags) return undefined
  try {
    const { args, toWorkingCopy, interdiff, files } = buildDiffSource({
      cwd: '.',
      vcs: 'jj',
      ...flags,
    })
    return { args: args.join(' '), toWorkingCopy, interdiff: !!interdiff, files }
  } catch {
    return undefined
  }
}

// After jjr/src/source.rs's a_parent_command_line_is_read_by_the_flags_rules
it("reads a parent jj's command line as skepsis's flags", () => {
  const rows: [string[], string, boolean, string[]?][] = [
    [['jj', 'diff'], '-r @', true],
    [['/opt/bin/jj', 'diff', '-r', '@-'], '-r @-', false],
    [['jj', 'diff', '--revisions=@'], '-r @', true],
    [['jj', 'diff', '-r@'], '-r @', true],
    [['jj', 'diff', '--revision', 'trunk()..@'], '-r trunk()..@', true],
    [['jj', '--color=always', 'diff', '--from', '@--'], '--from @--', true],
    [['jj', '--color', 'always', 'diff', '-f', 'a', '--to=@-'], '--from a --to @-', false],
    [['jj', '--config', 'ui.pager=["jjr"]', 'diff', '--git', 'src'], '-r @', true, ['src']],
    [['jj', 'diff', '--', '-r', '@-'], '-r @', true, ['-r', '@-']],
    [['jj', 'show'], '-r @', true],
    [['jj', 'show', '@-'], '-r @-', false],
    [['jj', 'show', '-r', '@'], '-r @', true],
    [['jj', 'show', '-T', 'x', '@'], '-r @', true],
    [['jj', 'interdiff', '--from', 'a'], '--from a', true],
    [['jj', 'interdiff', '-f', 'a', '-t', 'b'], '--from a --to b', false],
  ]
  for (const [argv, args, toWorkingCopy, files = []] of rows)
    expect(diffOf(argv), argv.join(' ')).toEqual({
      args,
      toWorkingCopy,
      interdiff: argv[1] === 'interdiff',
      files,
    })
})

// Ported from jjr's a_parent_jjr_cannot_tell_is_not_run_again, plus the rows of the test above that
// jjr re-runs but is unsure of. skepsis runs the diff its own way, so it leaves these alone.
it("leaves alone a command line it can't run the same", () => {
  for (const argv of [
    ['jj', 'dv'],
    ['jj', 'log', '-p'],
    ['jj', 'util', 'exec', '--', 'jj', 'diff'],
    ['jj', '--config', 'x=1'],
    ['jj', 'diff', '-r', '@', '-r', '@-'],
    ['jj', 'show', '@', '@-'],
    ['jj', '--at-op', 'abc', 'diff'],
    ['jj', '-R', '../x', 'diff'],
    ['jj', 'diff', '--ignore-working-copy'],
    ['jj', 'diff', '--stat'],
    ['jj', 'diff', '--context', '5'],
    ['jj', '--config', 'diff.git.context=0', 'diff'],
    ['jj', 'interdiff'],
    ['git', 'diff'],
    ['sh', '-c', 'jj diff | skepsis --tui'],
    [],
  ])
    expect(diffOf(argv), argv.join(' ')).toBeUndefined()
})

// After reads_a_processs_command_line. On macOS it needs node:ffi, from Node 26.
it.runIf(
  process.platform === 'linux' ||
    (process.platform === 'darwin' && Number(process.versions.node.split('.')[0]) >= 26),
)("reads a process's command line", () => {
  expect(commandLine(process.pid)).toEqual([
    process.argv0,
    ...process.execArgv,
    ...process.argv.slice(1),
  ])
})
