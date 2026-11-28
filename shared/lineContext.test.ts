/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { parseDiffFromFile, parsePatchFiles } from '@pierre/diffs'
import { describe, expect, it } from 'vitest'
import { lineContext } from './lineContext.ts'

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
