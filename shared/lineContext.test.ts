/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { parseDiffFromFile, parsePatchFiles } from '@pierre/diffs'
import { describe, expect, it } from 'vitest'
import { lineChanges, lineContext } from './lineContext.ts'

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}\n`).join('')

describe('lineContext', () => {
  it('takes two lines either side from a whole-file diff, clamped to the file', () => {
    const fileDiff = parseDiffFromFile(
      { name: 'f.txt', contents: lines(10) },
      { name: 'f.txt', contents: lines(10).replace('line 2\n', 'line two\n') },
      { context: Number.MAX_SAFE_INTEGER },
    )
    expect(lineContext(fileDiff, 'additions', 2, 3)).toEqual([
      { lines: [1, 5], text: 'line 1\nline two\nline 3\nline 4\nline 5' },
    ])
    expect(lineContext(fileDiff, 'deletions', 2, 2)).toEqual([
      { lines: [1, 4], text: 'line 1\nline 2\nline 3\nline 4' },
    ])
  })

  it('splits the excerpt where a partial diff hides lines', () => {
    const patch = [
      'diff --git a/f.txt b/f.txt',
      'index 1111111..2222222 100644',
      '--- a/f.txt',
      '+++ b/f.txt',
      '@@ -1,2 +1,2 @@',
      '-line 1',
      '+line one',
      ' line 2',
      '@@ -9,2 +9,2 @@',
      ' line 9',
      '-line 10',
      '+line ten',
      '',
    ].join('\n')
    const [fileDiff] = parsePatchFiles(patch).flatMap((p) => p.files)
    expect(lineContext(fileDiff!, 'additions', 1, 10)).toEqual([
      { lines: [1, 2], text: 'line one\nline 2' },
      { lines: [9, 10], text: 'line 9\nline ten' },
    ])
    expect(lineContext(fileDiff!, 'additions', 5, 5)).toBeNull()
  })
})

/** Builds a Change replacing `deletions` lines with one added line, at the
 *  given indices in each side's lines. */
const changeOf = (
  deletions: number,
  deletionLineIndex: number,
  additionLineIndex: number,
) =>
  ({
    type: 'change',
    additions: 1,
    deletions,
    additionLineIndex,
    deletionLineIndex,
  }) as const

describe('lineChanges', () => {
  const patch = [
    'diff --git a/f.txt b/f.txt',
    'index 1111111..2222222 100644',
    '--- a/f.txt',
    '+++ b/f.txt',
    '@@ -1,6 +1,6 @@',
    ' line 1',
    '-line 2',
    '+line two',
    '+line two b',
    ' line 3',
    ' line 4',
    '-line 5',
    ' line 6',
    '',
  ].join('\n')
  const [partial] = parsePatchFiles(patch).flatMap((p) => p.files)
  const whole = parseDiffFromFile(
    { name: 'f.txt', contents: lines(6) },
    {
      name: 'f.txt',
      contents: lines(6)
        .replace('line 2\n', 'line two\nline two b\n')
        .replace('line 5\n', ''),
    },
    { context: Number.MAX_SAFE_INTEGER },
  )

  it('gives each change the lines are in, from a partial or a whole-file diff', () => {
    for (const fileDiff of [partial!, whole]) {
      const two = {
        deletions: [2, 2],
        additions: [2, 3],
        diff: '-line 2\n+line two\n+line two b',
      }
      expect(lineChanges(fileDiff, 'additions', 3, 3)).toEqual([two])
      expect(lineChanges(fileDiff, 'deletions', 2, 2)).toEqual([two])
      // Removing old line 5 added no lines, so new lines 4–5 are in no change.
      const five = { deletions: [5, 5], additions: null, diff: '-line 5' }
      expect(lineChanges(fileDiff, 'deletions', 1, 6)).toEqual([two, five])
      expect(lineChanges(fileDiff, 'additions', 4, 5)).toBeNull()
    }
  })

  it('gives no old lines for removed lines that have no numbers, as in a combined diff', () => {
    // Merge hunk where line 3 replaced one line from each parent. The removed lines are present in
    // deletionLines with deletionStart = 0 (unnumbered).
    const merge: Parameters<typeof lineChanges>[0] = {
      additionLines: ['two', 'three', 'four', 'five'],
      deletionLines: ['three a', 'three b', 'five a'],
      isPartial: true,
      hunks: [
        {
          additionStart: 2,
          additionCount: 4,
          additionLineIndex: 0,
          deletionStart: 0,
          deletionCount: 3,
          deletionLineIndex: 0,
          hunkContent: [
            { type: 'context' },
            changeOf(2, 0, 1),
            { type: 'context' },
            changeOf(1, 2, 3),
          ],
        },
      ],
    }
    expect(lineChanges(merge, 'additions', 3, 3)).toEqual([
      { deletions: null, additions: [3, 3], diff: '-three a\n-three b\n+three' },
    ])
    expect(lineChanges(merge, 'additions', 5, 5)).toEqual([
      { deletions: null, additions: [5, 5], diff: '-five a\n+five' },
    ])
  })

  it('cuts a side longer than 12 lines to those around the lines commented on', () => {
    const before = Array.from({ length: 30 }, (_, i) => `old ${i + 1}\n`).join('')
    const after = Array.from({ length: 30 }, (_, i) => `new ${i + 1}\n`).join('')
    const fileDiff = parseDiffFromFile(
      { name: 'f.txt', contents: before },
      { name: 'f.txt', contents: after },
    )
    const [change] = lineChanges(fileDiff, 'additions', 10, 10)!
    expect(change!.deletions).toEqual([1, 30])
    const rows = change!.diff.split('\n')
    expect(rows.slice(0, 2)).toEqual(['…', '-old 8'])
    expect(rows.slice(12, 16)).toEqual(['-old 19', '…', '…', '+new 8'])
    expect(rows.at(-1)).toBe('…')
  })
})
