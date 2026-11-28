/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Edge-case diffs from delta's etc/examples (dandavison/delta, MIT licensed), stored in
// fixtures/delta (script-generated ones written out by hand). Each fixture must parse to the
// expected file/hunk counts and render top to bottom, unified and side by side, without throwing.
// Combined merge diffs (`diff --cc`) color each line by whether any parent's column has `+` or `-`,
// and number lines as the merge has them. ANSI color codes (such as `--color-moved`) are stripped.
import { expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { parsePatch } from './patch.ts'
import { open } from './harness.ts'

const dir = new URL('fixtures/delta/', import.meta.url)
// [files, hunks]
const counts: Record<string, [number, number]> = {
  '119-within-line-edits.diff': [2, 2],
  '121-unrecognized-content-before-diff.diff': [1, 1],
  '125-merge-conflict-1.diff': [1, 3],
  '125-merge-conflict-2.diff': [1, 1],
  '127-paths-with-spaces--added.diff': [2, 2],
  '127-paths-with-spaces--renamed.diff': [2, 0],
  '128-empty-file.diff': [1, 0],
  '139-file-with-space-delimited-dash.diff': [1, 1],
  '140-within-line-edits-counter-example.diff': [1, 1],
  '140-within-line-edits.diff': [2, 2],
  '189-merge-conflict.1.diff': [1, 2],
  '189-merge-conflict.2.diff': [1, 1],
  '189-merge-conflict.3.diff': [1, 1],
  '189-merge-conflict.4.diff': [1, 1],
  '189-merge-conflict.5.diff': [1, 1],
  '205-highlight-bug-1.diff': [1, 1],
  '205-highlight-bug-2.diff': [1, 1],
  '205-highlight-bug.diff': [1, 1],
  '308-side-by-side-tabs.diff': [1, 1],
  '345-keep-plus-minus-markers.diff': [4, 4],
  '388-whitespace-error-keep-plus-minus-marker.diff': [1, 1],
  '55-unicode-width.diff': [1, 1],
  '60-submodule.diff': [1, 1],
  '72-color-moved-2.diff': [1, 1],
  '72-color-moved-3.diff': [1, 2],
  '72-color-moved-4.diff': [1, 1],
  '72-color-moved.diff': [1, 1],
  '802-color-moved.diff': [1, 1],
  '813-cthulhu.diff': [14, 72],
  '822-hunk-header-within-merge-conflict.diff': [3, 9],
  '93-binary.diff': [1, 0],
}

it('every fixture has its counts listed', () => {
  expect(
    readdirSync(dir)
      .filter((f) => f.endsWith('.diff'))
      .toSorted(),
  ).toStrictEqual(Object.keys(counts).toSorted())
})

for (const [name, [files, hunks]] of Object.entries(counts)) {
  it(name, async () => {
    /* oxlint-disable no-await-in-loop -- keys typed one after another */
    const text = readFileSync(new URL(name, dir), 'utf8')
    const patch = parsePatch(text)
    expect([patch.files.length, patch.hunks.length]).toStrictEqual([files, hunks])
    for (const split of [false, true]) {
      const run = await open(text, { width: 100, height: 30 })
      if (split) await run.type('s')
      const first = run.screen()
      if (statSync(new URL(name, dir)).size < 2048) expect(first).toMatchSnapshot()
      // Page through the entire diff, then fold and unfold all files.
      for (
        let i = 0;
        i < 400 &&
        !run.app.view.status().join('').includes(`skepsis ${run.app.view.rows.length}/`);
        i++
      )
        await run.type(' ')
      await run.type('GEEgg')
    }
  })
}

it('paths: with spaces, renamed, a ` - ` in the name, mnemonic prefixes, a submodule', () => {
  const paths = (name: string) =>
    parsePatch(readFileSync(new URL(name, dir), 'utf8')).files.map((f) => f.label)
  expect(paths('127-paths-with-spaces--added.diff')).toStrictEqual([
    'nospace/file2',
    'with space/file1',
  ])
  expect(paths('127-paths-with-spaces--renamed.diff')).toStrictEqual([
    'nospace/file2 → nospace/file2-renamed',
    'with space/file1 → with space/file1-renamed',
  ])
  expect(paths('139-file-with-space-delimited-dash.diff')).toStrictEqual([
    'strange - file.txt',
  ])
  expect(paths('205-highlight-bug.diff')).toStrictEqual(['diff-test.txt'])
  expect(paths('308-side-by-side-tabs.diff')).toStrictEqual(['.config/git/config'])
  expect(
    parsePatch(
      'diff --git "a/caf\\303\\251 \\"x\\"" "b/caf\\303\\251 \\"x\\""\n',
    ).files.map((f) => f.path),
  ).toStrictEqual(['café "x"'])
})

it('text outside any file is kept, in order: --stat, commit headers, and what follows the last hunk', () => {
  const p = parsePatch(readFileSync(new URL('140-within-line-edits.diff', dir), 'utf8'))
  expect(p.files.map((f) => f.before)).toStrictEqual([
    ['commit 3f2c1b0', 'Author: Example <example@example.com>', '', '    Long change', ''],
    [
      '',
      'commit 9a8b7c6',
      'Author: Example <example@example.com>',
      '',
      '    Short change',
      '',
    ],
  ])
  expect(p.hunks.map((h) => h.lines.length)).toStrictEqual([2, 2])
  expect(
    parsePatch(readFileSync(new URL('60-submodule.diff', dir), 'utf8')).after,
  ).toStrictEqual(['Submodule submodule contains untracked content'])
})

it('a hand-edited hunk longer than its header says goes on', () => {
  const p = parsePatch(readFileSync(new URL('55-unicode-width.diff', dir), 'utf8'))
  expect(p.hunks[0]!.lines.filter((l) => l.kind !== 'ctx').length).toBe(11)
  expect(p.after).toBe(undefined)
})

it("color codes are removed, and a combined diff's lines are colored by their columns", () => {
  const moved = parsePatch(readFileSync(new URL('72-color-moved-2.diff', dir), 'utf8'))
  expect(moved.hunks[0]!.lines.map((l) => [l.kind, l.text])).toStrictEqual([
    ['del', 'class X: pass'],
    ['ctx', 'class Y: pass'],
    ['add', 'class X: pass'],
  ])
  const merge = parsePatch(readFileSync(new URL('125-merge-conflict-1.diff', dir), 'utf8'))
  expect(merge.hunks[0]!.lines.slice(0, 4).map((l) => [l.kind, l.text])).toStrictEqual([
    ['add', '<<<<<<< Updated upstream'],
    ['add', 'use std::process;'],
    ['add', '||||||| constructed merge base'],
    ['add', '======='],
  ])
})
