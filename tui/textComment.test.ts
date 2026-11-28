/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Tests pressing `c` with a mouse text selection to comment on exact line and column ranges,
// matching the web UI payload.
import { expect, it } from 'vitest'
import { buildPayload } from '../core/send.ts'
import { fixture, open, type Run } from './harness.ts'
import { parsePatch } from './patch.ts'
import { colors } from './theme.ts'
import { stringWidth } from './width.ts'

const markdown = fixture('markdown.patch')

const LONG = `const long = '${'x'.repeat(50)}Q tail'`
const TAB = "\tconst 中文 = 'start here'"
/** Test patch with a tab, wide characters, a line that wraps at 60 columns, and a second file. */
const patch = [
  'diff --git a/a.ts b/a.ts',
  'index 1111111..2222222 100644',
  '--- a/a.ts',
  '+++ b/a.ts',
  '@@ -1,3 +1,4 @@',
  ' const a = 1',
  '-const b = 2',
  `+${TAB}`,
  `+${LONG}`,
  ' const c = 3',
  'diff --git a/b.ts b/b.ts',
  '--- a/b.ts',
  '+++ b/b.ts',
  '@@ -1 +1 @@',
  '-const d = 4',
  '+const d = 5',
  '',
].join('\n')

/** Returns the `[col, row]` cell position of `text` (optionally following `after`). */
function cell(run: Run, text: string, after = ''): [number, number] {
  const lines = run.screen().split('\n')
  const y = lines.findIndex((l) => l.includes(after + text))
  expect(y, text).toBeGreaterThanOrEqual(0)
  const line = lines[y]!
  return [stringWidth(line.slice(0, line.indexOf(after + text) + after.length)), y]
}

/** Drags the mouse from `from` to `to` (inclusive) and releases. */
const drag = (run: Run, [x0, y0]: [number, number], [x1, y1]: [number, number]) =>
  run.type(`<press ${x0} ${y0}><drag ${x1} ${y1}><release ${x1} ${y1}>`)

/** Whether the cell at x, y is drawn as selected text. */
const selected = (run: Run, [x, y]: [number, number]) => {
  const grid = run.app.draw()
  return grid.bg[y * grid.width + x] === colors.textSelBg
}

it('comments on selected text across a tab, wide characters, and a wrapped line', async () => {
  const run = await open(patch, { send: true, width: 60, height: 20 })
  const start = cell(run, 'start here')
  const end = cell(run, 'Q tail')
  // Verify that the long line wrapped so Q sits on the next screen row.
  expect(end[1]).toBe(cell(run, 'const long')[1] + 1)
  await drag(run, start, end)
  await run.type('c')
  // The text stays selected while the box is open, and the box is under its last line.
  expect(selected(run, start)).toBe(true)
  expect(selected(run, end)).toBe(true)
  expect(selected(run, [end[0] + 1, end[1]])).toBe(false)
  const lines = run.screen().split('\n')
  expect(lines[end[1] + 1]).toMatch(/New comment/)
  await run.type('why?<enter>')
  const columns: [number, number] = [TAB.indexOf('start'), LONG.indexOf('Q') + 1]
  expect(run.sent).toMatchObject([
    { file: 'a.ts', side: 'additions', lines: [2, 3], columns, text: 'why?' },
  ])
  const p = buildPayload(null, '/r', run.sent[0] as Parameters<typeof buildPayload>[2])
  expect(p.prompt).toContain(`\tconst 中文 = '⟦start here'\n${LONG.replace('Q', 'Q⟧')}\n`)
})

it('comments on part of one line, on the side its panel shows', async () => {
  const run = await open(patch, { send: true, width: 120, height: 20 })
  await run.type('s')
  // Side by side, the removed line is on the left.
  const b = cell(run, 'b = 2')
  await drag(run, b, [b[0] + 4, b[1]])
  await run.type('cthe b<enter>')
  expect(run.sent).toMatchObject([
    { file: 'a.ts', side: 'deletions', lines: [2, 2], columns: [6, 11], text: 'the b' },
  ])
})

it('comments on the text drawn after an emoji that word emphasis changed within', async () => {
  const zwj = [
    'diff --git a/g.txt b/g.txt',
    '--- a/g.txt',
    '+++ b/g.txt',
    '@@ -1 +1 @@',
    '-zwj: 👩\u200d💻 end',
    '+zwj: 🧑🏽\u200d🚀 end',
    '',
  ].join('\n')
  const run = await open(zwj, { send: true, width: 60, height: 10 })
  const end = cell(run, 'end')
  await drag(run, end, [end[0] + 2, end[1]])
  await run.type('cx<enter>')
  expect(run.sent).toMatchObject([{ side: 'deletions', lines: [1, 1], columns: [11, 14] }])
})

it('keeps a selection to the side and the file it starts in', async () => {
  const run = await open(patch, { send: true, width: 60, height: 20 })
  // Dragging from a removed line across added lines into the next file clamps to the old side's
  // lines 2–3 in the starting file, the end of the hunk, through the end of line 3.
  const from = cell(run, 'b = 2')
  await drag(run, from, cell(run, 'd = 5'))
  await run.type('cx<enter>')
  expect(run.sent).toMatchObject([
    { file: 'a.ts', side: 'deletions', lines: [2, 3], columns: [6, 'const c = 3'.length] },
  ])
})

it('whole lines selected as text are a comment on the lines', async () => {
  const run = await open(patch, { send: true, width: 60, height: 20 })
  const [x, y] = cell(run, 'const a = 1')
  await drag(run, [x, y], [x + 'const a = 1'.length - 1, y])
  await run.type('cx<enter>')
  expect(run.sent).toMatchObject([{ side: 'additions', lines: [1, 1], columns: null }])
})

it('says why a selection that starts on a header has no comment', async () => {
  const run = await open(patch, { send: true, width: 60, height: 20 })
  await drag(run, cell(run, '@@ -1,3'), cell(run, 'b = 2'))
  await run.type('c')
  expect(run.screen().split('\n').at(-1)).toMatch(/selection starts outside/)
  expect(run.app.view.editor).toBeUndefined()
})

it('esc closes the box and the selection, and scrolling keeps both', async () => {
  const run = await open(patch, { send: true, width: 60, height: 20 })
  const start = cell(run, 'start here')
  await drag(run, start, [start[0] + 4, start[1]])
  await run.type('c')
  await run.type('<wheel-down 5 5>')
  const moved = cell(run, 'start here')
  expect(selected(run, moved)).toBe(true)
  expect(run.app.view.editor).toBeDefined()
  await run.type('<esc>')
  expect(run.app.view.editor).toBeUndefined()
  expect(selected(run, cell(run, 'start here'))).toBe(false)
})

it('selected text wins over selected lines', async () => {
  const run = await open(patch, { send: true, width: 60, height: 20 })
  await run.type('jjxj')
  const start = cell(run, 'start here')
  await drag(run, start, [start[0] + 4, start[1]])
  await run.type('cx<enter>')
  expect(run.sent).toMatchObject([
    { lines: [2, 2], columns: [TAB.indexOf('start'), TAB.indexOf('start') + 5] },
  ])
})

it('text selected in the preview is no source selection: c comments on the line', async () => {
  const run = await open(markdown, { send: true, width: 100, height: 22 })
  await run.type('jjm')
  const r = run.app.rects.preview!
  const lines = run.screen().split('\n')
  const y = lines.findIndex((l) => l.slice(r.x).startsWith('Some'))
  await drag(run, [r.x, y], [r.x + 8, y])
  await run.type('<tab>cx<enter>')
  expect(run.sent).toMatchObject([{ columns: null }])
})

it('a failed send and a change on disk keep the text selected', async () => {
  const run = await open(patch, { send: async () => 'boom', width: 60, height: 20 })
  const start = cell(run, 'start here')
  await drag(run, start, [start[0] + 4, start[1]])
  await run.type('cwhy?<enter>')
  expect(run.app.view.editor?.error).toStrictEqual(['boom'])
  expect(selected(run, cell(run, 'start here'))).toBe(true)
  run.app.update(parsePatch(patch.replace('d = 5', 'd = 6'), 4))
  expect(run.app.patch.text).toContain('d = 6')
  expect(selected(run, cell(run, 'start here'))).toBe(true)
})
