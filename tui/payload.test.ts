/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { parsePatchFiles } from '@pierre/diffs'
import { describe, expect, it } from 'vitest'
import { lineChanges, lineContext } from '../shared/lineContext.ts'
import { fixture, open } from './harness.ts'
import { parsePatch } from './patch.ts'
import { parseDisplayPatch, reviewBlockAt, reviewLines, sendInput } from './payload.ts'

// The page builds `code` and `changes` from @pierre/diffs's parse of the patch; the TUI from its
// own. For the same lines, both must send the same.
describe('sendInput', () => {
  const patch = [
    fixture('basic.patch'),
    // Tabs (expanded for display, sent raw) and context extending past the comment on both sides.
    'diff --git a/t.go b/t.go\nindex 1234567..89abcde 100644\n--- a/t.go\n+++ b/t.go\n',
    '@@ -3,6 +3,6 @@ func f() {\n \ta := 1\n \tb := 2\n-\tc := 3\n+\tc := 4\n \td := 5\n \te := 6\n',
    // Changes of each kind: a line that became two, a removal, an addition, and two that became
    // one.
    'diff --git a/changes.txt b/changes.txt\nindex 1111111..2222222 100644\n',
    '--- a/changes.txt\n+++ b/changes.txt\n',
    '@@ -1,7 +1,7 @@\n line 1\n-line 2\n+line two\n+\tline two b\n line 3\n-line 4\n line 5\n',
    ' line 6\n+line 6½\n line 7\n',
    '@@ -20,3 +20,2 @@\n line 20\n-line 21\n-line 22\n+line 21 and 22\n',
  ].join('')
  const page = parsePatchFiles(patch).flatMap((p) => p.files)
  const tui = parsePatch(patch)
  const cases: [string, 'old' | 'new', number, number][] = [
    ['src/lib.rs', 'new', 10, 11],
    ['src/lib.rs', 'old', 2, 2],
    ['src/lib.rs', 'new', 1, 12],
    ['notes.txt', 'new', 2, 2],
    ['t.go', 'new', 5, 5],
    ['t.go', 'old', 4, 6],
    ['changes.txt', 'new', 1, 1],
    ['changes.txt', 'new', 2, 3],
    ['changes.txt', 'old', 2, 4],
    ['changes.txt', 'new', 5, 8],
    ['changes.txt', 'old', 1, 22],
    ['changes.txt', 'new', 21, 21],
  ]
  it.each(cases)('%s %s %d–%d', (file, side, first, last) => {
    const index = tui.files.findIndex((f) => f.path === file)
    const input = sendInput(tui, { file: index, side, line: first, end_line: last }, 'x')
    const fileDiff = page.find((f) => f.name === file)!
    const pageSide = side === 'new' ? 'additions' : 'deletions'
    expect(input.code).toStrictEqual(lineContext(fileDiff, pageSide, first, last))
    expect(input.changes).toStrictEqual(lineChanges(fileDiff, pageSide, first, last))
    expect(input.blob).toBe(
      (side === 'new' ? fileDiff.newObjectId : fileDiff.prevObjectId)?.replace(
        /^0+$/,
        '',
      ) || null,
    )
  })

  it('gives each change the old lines are in', () => {
    const file = tui.files.findIndex((f) => f.path === 'changes.txt')
    const target = { file, side: 'old', line: 2, end_line: 4 } as const
    expect(sendInput(tui, target, '').changes).toStrictEqual([
      { deletions: [2, 2], additions: [2, 3], diff: '-line 2\n+line two\n+\tline two b' },
      { deletions: [4, 4], additions: null, diff: '-line 4' },
    ])
  })
})

/** Builds a single-file git patch for `path`, with an index line of `blobs` and the hunks in
 * `body`. */
const file = (path: string, body: string, blobs: string) =>
  `diff --git a/${path} b/${path}\nindex ${blobs} 100644\n--- a/${path}\n+++ b/${path}\n${body}`

// A git log -p: commit headers before each file, and the same file in each.
const log = [
  'commit 1111\nAuthor: A <a@example.com>\n\n    First\n\n',
  file('a.txt', '@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n', '1111111..2222222'),
  'commit 2222\nAuthor: A <a@example.com>\n\n    Second\n\n',
  file('a.txt', '@@ -1,3 +1,3 @@\n one\n-TWO\n+2\n three\n', '2222222..3333333'),
].join('')

describe('a path a git log -p has twice', () => {
  it('sends the blob of the commit commented on', () => {
    const input = sendInput(parsePatch(log), { file: 1, side: 'new', line: 2 }, 'x')
    expect(input.blob).toBe('3333333')
  })

  it('sends the code of the commit commented on', async () => {
    const run = await open(log, { send: true, height: 30 })
    const v = run.app.view
    while (v.cursorRow.left?.text !== '2') v.key('j')
    await run.type('cx<enter>')
    expect(run.sent[0]).toMatchObject({ file: 'a.txt', code: [{ text: 'one\n2\nthree' }] })
  })
})

describe('a combined diff', () => {
  // A merge: parent 1 has a b e, parent 2 has a c e, the merge a d e.
  const merge = parsePatch(
    [
      'diff --cc f.txt\nindex 1111111,2222222..3333333\n--- a/f.txt\n+++ b/f.txt\n',
      '@@@ -1,3 -1,3 +1,3 @@@\n  a\n- b\n -c\n++d\n  e\n',
    ].join(''),
  )

  it("numbers its lines as the merge has them, since each parent's numbers differ", () => {
    expect(merge.hunks[0]!.lines.map((l) => [l.text, l.old, l.new])).toStrictEqual([
      ['a', 0, 1],
      ['b', 0, 0],
      ['c', 0, 0],
      ['d', 0, 2],
      ['e', 0, 3],
    ])
  })

  it("sends its code without the diff's markers", () => {
    const input = sendInput(merge, { file: 0, side: 'new', line: 2 }, 'x')
    expect(input.code).toStrictEqual([{ lines: [1, 3], text: 'a\nd\ne' }])
  })

  it('sends the lines its change removed, with no old line numbers, which it has none of', () => {
    const input = sendInput(merge, { file: 0, side: 'new', line: 2 }, 'x')
    expect(input.changes).toStrictEqual([
      { deletions: null, additions: [2, 2], diff: '-b\n-c\n+d' },
    ])
  })
})

describe('review block validation', () => {
  it.each([
    ['notes.csv', '<review>', 'hello', '</review>', 3],
    ['doc.xml', '<review>', '<price/>', '</review>', 0],
    ['a.css', '/* <review> */', '/* note */ .price {} /* note */', '/* </review> */', 0],
    ['a.ts', '# <review>', '#wrong', '# </review>', 0],
  ] as const)(
    'uses the comment syntax for %s',
    async (name, opening, body, close, count) => {
      const patch = await parseDisplayPatch(
        file(
          name,
          ['@@ -0,0 +1,3 @@', '+' + opening, '+' + body, '+' + close, ''].join('\n'),
          '1111111..2222222',
        ),
      )
      expect(reviewLines(patch, 0).size).toBe(count)
    },
  )

  it('rejects blocks with executable lines, mismatched syntax, or bare tags in source files', async () => {
    const mixed = await parseDisplayPatch(
      file(
        'a.ts',
        [
          '@@ -1,1 +1,7 @@',
          ' const a = 1',
          '+// <review>',
          '+const dangerous = deleteAll()',
          '+// </review>',
          '+<review>',
          '+bare in ts',
          '+</review>',
          '',
        ].join('\n'),
        '1111111..2222222',
      ),
    )
    expect(reviewLines(mixed, 0).size).toBe(0)
    expect(reviewBlockAt(mixed, 0, 2)).toBeUndefined()
    expect(reviewBlockAt(mixed, 0, 3)).toBeUndefined()
    expect(reviewBlockAt(mixed, 0, 5)).toBeUndefined()
  })

  it('accepts valid commented blocks and bare blocks in plain text files', async () => {
    const ts = await parseDisplayPatch(
      file(
        'a.ts',
        [
          '@@ -1,1 +1,4 @@',
          ' const a = 1',
          '+// <review>',
          '+// check this',
          '+// </review>',
          '',
        ].join('\n'),
        '1111111..2222222',
      ),
    )
    expect(reviewLines(ts, 0).size).toBe(3)
    expect(reviewBlockAt(ts, 0, 3)).toEqual({
      line: 2,
      lines: ['// <review>', '// check this', '// </review>'],
    })

    const txt = await parseDisplayPatch(
      file(
        'notes.txt',
        ['@@ -1,1 +1,4 @@', ' hello', '+<review>', '+note', '+</review>', ''].join('\n'),
        '1111111..2222222',
      ),
    )
    expect(reviewLines(txt, 0).size).toBe(3)
    expect(reviewBlockAt(txt, 0, 3)?.line).toBe(2)
  })
})
