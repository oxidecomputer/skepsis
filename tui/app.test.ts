/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { expect, it } from 'vitest'
import { drawEditor } from './draw.ts'
import { Grid } from './grid.ts'
import { fixture, open, shown } from './harness.ts'
import { Images, picture } from './images.ts'
import { InputParser } from './input.ts'
import { sanitizeTerminalOutput } from './pager.ts'
import { parsePatch } from './patch.ts'
import { screenOf } from './pty.ts'
import { Screen } from './screen.ts'
import { frameBytes } from './term.ts'
import { TextArea } from './textarea.ts'
import { colors } from './theme.ts'

const basic = fixture('basic.patch')
const unicode = fixture('unicode.patch')
/** A comment, `why?`, in a `<review>` block on lines 2–4 of a.ts. */
const withReview = [
  'diff --git a/a.ts b/a.ts',
  '--- a/a.ts',
  '+++ b/a.ts',
  '@@ -1,2 +1,5 @@',
  ' const a = 1',
  '+// <review>',
  '+// why?',
  '+// </review>',
  ' const b = 2',
  '',
].join('\n')

it('opens on the first file', async () => {
  expect(await shown(basic, '')).toMatchSnapshot()
})

it('j and k move by row, skipping blank rows', async () => {
  expect(await shown(basic, 'jjjjjjjjjjjk')).toMatchSnapshot()
})

it('G goes to the bottom and gg to the top', async () => {
  const run = await open(basic, { height: 8 })
  await run.type('G')
  expect(run.screen()).toMatchSnapshot()
  await run.type('gg')
  expect(run.screen()).toMatchSnapshot()
})

it('scrolls by half a page and by wheel', async () => {
  const run = await open(basic, { height: 8 })
  await run.type('d')
  expect(run.screen()).toMatchSnapshot()
  await run.type('<wheel-down 5 3>')
  expect(run.screen()).toMatchSnapshot()
})

it('tab folds the hunk, e the file, and E every file', async () => {
  expect(await shown(basic, 'jj<tab>')).toMatchSnapshot()
  expect(await shown(basic, 'jje')).toMatchSnapshot()
  expect(await shown(basic, 'E')).toMatchSnapshot()
})

it('searches as typed, and n goes to the next match', async () => {
  const run = await open(basic)
  await run.type('/thi')
  expect(run.screen()).toMatchSnapshot()
  await run.type('<enter>n')
  expect(run.screen()).toMatchSnapshot()
  await run.type('<esc>')
  expect(run.screen().split('\n').at(-1)).toMatchSnapshot()
})

it('n and p go by file outside a search, and n and N by match in one', async () => {
  const run = await open(basic)
  const v = run.app.view
  await run.type('n')
  expect(v.file).toBe(1)
  await run.type('N')
  expect(v.file).toBe(1)
  await run.type('p')
  expect(v.file).toBe(0)
  await run.type('/thi<enter>')
  const first = v.screen.cursor
  await run.type('n')
  expect(v.screen.cursor).not.toBe(first)
  await run.type('p')
  expect(v.file).toBe(2)
  await run.type('N')
  expect(v.screen.cursor).toBe(first)
  await run.type('<esc>p')
  expect(v.file).toBe(0)
})

it('n and p put the file header on the top line, unless that scrolls past the end', async () => {
  const patch = Object.entries({ 'a.txt': 10, 'b.txt': 10, 'c.txt': 2 })
    .map(
      ([name, n]) =>
        `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n` +
        `@@ -0,0 +1,${n} @@\n${Array.from({ length: n }, (_, i) => `+line ${i + 1}\n`).join('')}`,
    )
    .join('')
  const run = await open(patch, { height: 8 })
  const body = () => run.screen().split('\n').slice(0, -1)
  const header = (name: string) => body().findIndex((l) => l.slice(1).startsWith(name))
  await run.type('n')
  expect(header('b.txt')).toBe(0)
  // The last file is too short to reach the top, so the diff's last row ends on the bottom line.
  await run.type('n')
  expect(header('c.txt')).toBe(body().length - 4)
  expect(body().at(-1)).toMatch(/\+line 2\b/)
  // p puts the header at the top even when it was already on screen.
  await run.type('p<wheel-up 5 3>j')
  expect(header('b.txt')).toBeGreaterThan(0)
  await run.type('p')
  expect(header('b.txt')).toBe(0)
})

it('a search shows its query, count, and keys at the left of the status row', async () => {
  const run = await open(basic)
  await run.type('/thi<enter>')
  const status = () => run.screen().split('\n').at(-1)
  expect(status()).toBe(
    ' skepsis 10/22  ·  /thi  1 of 2 · n N next, previous · esc end  ·  src/lib.rs:12',
  )
  // A note truncates the file path and then itself, preserving the search bar.
  await run.type('y')
  expect(status()).toBe(
    ' skepsis 10/22  ·  /thi  1 of 2 · n N next, previous · esc end    copied 1 line',
  )
  await run.type('/zzz<enter>')
  expect(status()).toMatch(/^ skepsis 10\/22 {2}· {2}\/zzz {2}no matches · n N/)
})

it('wide characters, emoji, and tabs wrap by display width', async () => {
  const run = await open(unicode, { width: 40, height: 14 })
  await run.type('')
  expect(run.screen()).toMatchSnapshot()
  run.app.resize(60, 10)
  expect(run.screen()).toMatchSnapshot()
})

it('emphasis and search matches style a grapheme whole, never part of one', async () => {
  const patch = [
    'diff --git a/g.txt b/g.txt',
    '--- a/g.txt',
    '+++ b/g.txt',
    '@@ -1,2 +1,2 @@',
    '-zwj: 👩\u200d💻 end',
    '-family: 👨\u200d👩\u200d👧\u200d👦 end',
    '+zwj: 🧑🏽\u200d🚀 end',
    '+family: 👨\u200d👩\u200d👦 end',
    '',
  ].join('\n')
  const run = await open(patch, { width: 60, height: 10 })
  await run.type('/💻')
  const grid = run.app.draw()
  const row = (text: string) => grid.lines().findIndex((l) => l.includes(text))
  const bgOf = (y: number, g: string) =>
    grid.bg[y * grid.width + grid.ch.slice(y * grid.width, (y + 1) * grid.width).indexOf(g)]
  for (const g of [
    '👩\u200d💻',
    '👨\u200d👩\u200d👧\u200d👦',
    '🧑🏽\u200d🚀',
    '👨\u200d👩\u200d👦',
  ])
    expect(row(g), grid.lines().join('\n')).toBeGreaterThanOrEqual(0)
  // Searching for part of an emoji matches the whole grapheme. Word emphasis within one covers the
  // whole emoji.
  expect(bgOf(row('zwj: 👩'), '👩\u200d💻')).toBe(colors.matchBg)
  expect(bgOf(row('family: 👨\u200d👩\u200d👧'), '👨\u200d👩\u200d👧\u200d👦')).toBe(
    colors.delEmph,
  )
})

it('a row the terminal measures wider than its cells stays on its row', async () => {
  // xterm.js splits ZWJ sequences into multiple cells, causing the rendered row to overflow.
  const patch = ['diff --git a/g.txt b/g.txt', '--- a/g.txt', '+++ b/g.txt', '@@ -1 +1 @@']
  const run = await open([...patch, '-a 👩\u200d💻 b', '+a 👩 b', ''].join('\n'), {
    height: 6,
  })
  const grid = run.app.draw()
  const screen = await screenOf(frameBytes(undefined, grid), grid.height, grid.width)
  expect(screen.slice(-2).map((l) => l.trimEnd())).toStrictEqual(grid.lines().slice(-2))
})

it('side by side pairs removed and added lines', async () => {
  expect(await shown(basic, 's', { width: 90 })).toMatchSnapshot()
  expect(await shown(unicode, 's', { width: 70 })).toMatchSnapshot()
})

it('the comment box wraps, adds lines, undoes, and sends JSON', async () => {
  const run = await open(basic, { send: true, height: 14 })
  await run.type('JJjxjc')
  await run.type('a comment long enough to wrap onto a second row of the box<alt-enter>two')
  expect(run.screen()).toMatchSnapshot()
  await run.type(' more<ctrl-z>')
  await run.type('<paste pasted>')
  await run.type('<enter>')
  expect(run.sent).toStrictEqual([
    {
      file: 'src/lib.rs',
      side: 'additions',
      lines: [10, 11],
      columns: null,
      code: [{ lines: [10, 12], text: 'fn eleven() {}\nfn twelve() {}\nfn thirteen() {}' }],
      changes: [{ deletions: null, additions: [11, 11], diff: '+fn twelve() {}' }],
      blob: '2222222',
      text: 'a comment long enough to wrap onto a second row of the box\ntwo pasted',
    },
  ])
  expect(run.screen()).toMatchSnapshot()
})

it('the comment box needs --send, and esc cancels it', async () => {
  expect(await shown(basic, 'jc')).toContain(
    "Can't comment: pass --send <command> or diff the working copy",
  )
  const run = await open(basic, { send: true })
  await run.type('jjchello<esc>')
  expect(run.sent).toStrictEqual([])
  expect(run.screen()).toMatchSnapshot()
})

it('a failed send shows why in the comment box, which keeps the comment', async () => {
  const run = await open(basic, { send: async () => 'boom', height: 14 })
  await run.type('jjchello<enter>')
  expect(run.app.view.editor?.area.value).toBe('hello')
  expect(run.screen()).toMatchSnapshot()
  const grid = run.app.draw()
  const at = grid.lines().findIndex((l) => l.includes('│ boom'))
  expect(grid.fg[at * grid.width + grid.lines()[at]!.indexOf('boom')]).toBe(colors.error)
  // The next edit clears it, and enter sends again.
  await run.type('!')
  expect(run.screen()).not.toContain('boom')
  await run.type('<enter>')
  expect(run.sent.length).toBe(2)
})

it('draws a note at the right of the status row, and floats a refusal or an error over the diff', async () => {
  const run = await open(basic, { send: true, height: 14 })
  await run.type('jjchello<enter>')
  /** Returns the foreground color of the first character of `text` on its row. */
  const fgOf = (text: string) => {
    const grid = run.app.draw()
    const y = grid.lines().findIndex((l) => l.includes(text))
    return grid.fg[y * grid.width + grid.lines()[y]!.indexOf(text)]
  }
  expect(run.screen().split('\n').at(-1)).toMatch(
    /src\/lib.rs:1 \(new\) +sent: src\/lib.rs:1$/,
  )
  expect([fgOf('skepsis'), fgOf('sent:')]).toStrictEqual([colors.statusFg, colors.fg])
  run.refresh = () => Promise.reject(new Error('jj: no repository here\nmore'))
  await run.type('r')
  // An error is in a box over the diff, in the error color, and not on the status row.
  const rows = run.screen().split('\n')
  expect(rows.at(-1)).not.toContain('jj:')
  expect(rows.slice(0, -1).some((l) => l.includes('│ jj: no repository here │'))).toBe(true)
  expect(fgOf('jj:')).toBe(colors.error)
  // A refusal is in the same box, in the box's own color.
  await run.type('ggR')
  expect(run.screen().split('\n').at(-1)).not.toContain("Can't resolve")
  expect(fgOf("Can't resolve")).toBe(colors.fileFg)
})

it('cuts a long error at five lines, and gives the message of a send that throws', async () => {
  const long = Array.from({ length: 8 }, (_, i) => `line ${i + 1} `.repeat(12)).join('\n')
  const run = await open(basic, { send: async () => long, height: 20 })
  await run.type('jjchello<enter>')
  expect(run.app.view.editor!.error!.length).toBe(5)
  expect(run.app.view.editor!.error!.at(-1)).toMatch(/ …$/)
  expect(run.screen()).toMatchSnapshot()

  const thrown = await open(basic, {
    send: () => Promise.reject(new Error('no payload')),
    height: 14,
  })
  await thrown.type('jjchello<enter>')
  expect(thrown.app.view.editor!.error).toStrictEqual(['no payload'])
})

it('shows that a send is going, and ignores keys in the box until it ends', async () => {
  let done: ((error?: string) => void) | undefined
  const run = await open(basic, {
    send: () => new Promise((resolve) => (done = resolve)),
    height: 14,
  })
  await run.type('jjchello')
  const enter = () => {
    for (const e of new InputParser().feed('\r')) run.app.input(e)
  }
  enter()
  expect(run.screen()).toContain('sending…')
  enter()
  for (const e of new InputParser().feed('x')) run.app.input(e)
  expect(run.sent.length).toBe(1)
  expect(run.app.view.editor!.area.value).toBe('hello')
  done!('exited with 1')
  await run.app.busy
  expect(run.screen()).toContain('exited with 1')
  expect(run.screen()).not.toContain('sending…')
})

it('the files panel moves the diff, by key and by click', async () => {
  const run = await open(basic, { height: 12 })
  await run.type('bj')
  expect(run.screen()).toMatchSnapshot()
  await run.type('<click 2 2>')
  expect(run.screen()).toMatchSnapshot()
  await run.type('<tab>j')
  expect(run.screen().split('\n').at(-1)).toMatchSnapshot()
})

it('the files panel and the picker scroll by wheel, and the panel follows the diff', async () => {
  const many = Array.from(
    { length: 40 },
    (_, i) =>
      `diff --git a/f${i}.txt b/f${i}.txt\n--- a/f${i}.txt\n+++ b/f${i}.txt\n@@ -1 +1 @@\n-a\n+b\n`,
  ).join('')
  const run = await open(many, { width: 80, height: 12 })
  const panel = () =>
    run
      .screen()
      .split('\n')
      .slice(0, -1)
      .map((l) => /f\d+\.txt/.exec(l.slice(0, 20))?.[0])
  await run.type('b')
  expect(panel()[0]).toBe('f0.txt')
  await run.type('<wheel-down 2 2>')
  expect(panel()[0]).toBe('f3.txt')
  // Jumping to the end scrolls the last file into view while keeping the panel filled.
  await run.type('G')
  expect(panel().at(-1)).toBe('f39.txt')
  expect(panel().every(Boolean)).toBe(true)
  // Reopened from a file in the middle, the panel shows that file. Reopened near the end, it shows
  // a full list.
  await run.type('bgg')
  await run.type('n'.repeat(20))
  await run.type('b')
  expect(panel()).toContain('f20.txt')
  await run.type('bG')
  await run.type('b')
  expect(panel().every(Boolean)).toBe(true)
  await run.type('<ctrl-p>')
  const list = run.app.rects.list!
  const first = () => /f\d+\.txt/.exec(run.screen().split('\n')[list.y]!)?.[0]
  expect(first()).toBe('f0.txt')
  await run.type(`<wheel-down ${list.x + 2} ${list.y}>`)
  expect(first()).toBe('f3.txt')
})

it('the files panel of a short diff opened from a later file shows every file', async () => {
  const run = await open(basic, { height: 12 })
  await run.type('nb')
  expect(run.screen().split('\n').slice(0, 3).join('\n')).toMatch(/lib\.rs[^]*README\.md/)
})

it('the picker filters by fuzzy match and goes to the file', async () => {
  const run = await open(basic, { height: 14 })
  await run.type('<ctrl-p>')
  expect(run.screen()).toMatchSnapshot()
  await run.type('nt')
  expect(run.screen()).toMatchSnapshot()
  await run.type('<enter>')
  expect(run.screen().split('\n').at(-1)).toMatchSnapshot()
})

it('a click in the picker goes to that file', async () => {
  const run = await open(basic, { height: 14 })
  await run.type('<ctrl-p>')
  const lines = run.screen().split('\n')
  const y = lines.findIndex((l) => l.includes('README.md'))
  await run.type(`<click 20 ${y}>`)
  expect(run.screen().split('\n').at(-1)!).toMatch(/README\.md/)
})

it('help lists the keys over the dimmed diff, and a key closes it', async () => {
  const run = await open(basic, { height: 24 })
  await run.type('?')
  expect(run.screen()).toMatchSnapshot()
  await run.type('j')
  expect(run.screen()).toMatchSnapshot()
})

it('text selection copies what was drawn, by display width', async () => {
  const run = await open(unicode, { width: 60, height: 14 })
  const lines = run.screen().split('\n')
  const y = lines.findIndex((l) => l.includes('中文字符和'))
  const x = lines[y]!.indexOf('中')
  // Drag across the second through fourth wide characters (2 cells each).
  await run.type(`<press ${x + 2} ${y}><drag ${x + 7} ${y}>`)
  expect(run.screen()).toMatchSnapshot()
  await run.type(`<release ${x + 7} ${y}>`)
  expect(run.copied).toStrictEqual(['文字符'])
})

it('text selection over a wrapped line joins it without a newline', async () => {
  const run = await open(unicode, { width: 40, height: 14 })
  const lines = run.screen().split('\n')
  const y = lines.findIndex((l) => l.includes('全角'))
  await run.type(`<press 15 ${y}><drag 20 ${y + 1}><release 20 ${y + 1}>`)
  expect(run.copied.length).toStrictEqual(1)
  expect(run.copied[0]).not.toMatch(/\n/)
})

it('a gutter drag selects lines, and y copies them', async () => {
  const run = await open(basic, { height: 14 })
  await run.type('<press 3 7><drag 3 8><release 3 8>')
  expect(run.screen().split('\n').at(-1)!).toMatch(/2 lines selected/)
  await run.type('y')
  expect(run.copied).toStrictEqual(['fn eleven() {}\nfn twelve() {}'])
})

it('a wide terminal opens side by side, and s pins the other layout until pressed again', async () => {
  const run = await open(basic, { width: 170, height: 12 })
  const view = run.app.view
  // App#draw propagates the new layout dimensions to View.
  const resize = (width: number) => (run.app.resize(width, 12), run.app.draw())
  expect([view.split, view.layout]).toStrictEqual([true, 'auto'])
  resize(100)
  expect([view.split, view.layout]).toStrictEqual([false, 'auto'])
  resize(170)
  await run.type('s')
  expect([view.split, view.layout]).toStrictEqual([false, 'unified'])
  resize(100)
  resize(170)
  expect(view.split).toBe(false)
  await run.type('s')
  expect([view.split, view.layout]).toStrictEqual([true, 'auto'])
  resize(100)
  expect(view.split).toBe(false)
  await run.type('s')
  expect([view.split, view.layout]).toStrictEqual([true, 'split'])
})

/** Builds a single-file git diff section with header, index line, and `body` hunks. */
const file = (path: string, body: string, blobs = '1111111..2222222') =>
  `diff --git a/${path} b/${path}\nindex ${blobs} 100644\n--- a/${path}\n+++ b/${path}\n${body}`

// Multi-commit `git log -p` fixture with commit headers before each file.
const log = [
  'commit 1111\nAuthor: A <a@example.com>\n\n    First\n\n',
  file('a.txt', '@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n', '1111111..2222222'),
  'commit 2222\nAuthor: A <a@example.com>\n\n    Second\n\n',
  file('a.txt', '@@ -1,3 +1,3 @@\n one\n-TWO\n+2\n three\n', '2222222..3333333'),
].join('')

it('K and k on a folded file with commit text before it move up', async () => {
  const run = await open(log)
  // Fail fast instead of hanging if Screen#prev loops: a screen of rows never takes this many
  // steps.
  const prev = Screen.prototype.prev
  let steps = 0
  Screen.prototype.prev = function (this: Screen, i: number) {
    if (++steps > 100_000) throw new Error('Screen#prev loops')
    return prev.call(this, i)
  }
  try {
    await run.type('e')
    expect(() => run.app.view.key('K')).not.toThrow()
    await run.type('ne')
    const at = run.app.view.screen.cursor
    await run.type('k')
    expect(run.app.view.screen.cursor).toBeLessThan(at)
  } finally {
    Screen.prototype.prev = prev
  }
})

it('a scrollbar drag onto the status row scrolls to the end', async () => {
  const run = await open(log, { height: 16 })
  const x = run.app.view.textWidth
  expect(run.screen()).not.toContain('+2')
  // Line 15 is the status row: the diff is lines 0 to 14.
  await run.type(`<press ${x} 0><drag ${x} 15>`)
  expect(run.screen()).toContain('+2')
})

it('r showing an empty diff says so, and keys there say why they do nothing', async () => {
  const run = await open(log, { height: 10, send: true })
  run.refresh = async () => {
    run.app.update(parsePatch(''))
    return undefined
  }
  await run.type('r')
  expect(run.screen()).toContain('The diff is empty')
  // The status row has no file segment when the diff is empty.
  expect(run.screen().split('\n').at(-1)).not.toMatch(/·\s+·|·$/)
  await run.type('jketabmc')
  expect(run.app.view.message).toBe('c comments on lines: put the cursor on a line')
})

it('a terminal too narrow for text after the gutter shows each line on one row', async () => {
  const run = await open(basic, { width: 15, height: 20 })
  const v = run.app.view
  expect(v.rows.every((r, i) => r.kind !== 'line' || v.screen.height(i) === 1)).toBe(true)
})

it('on a very short screen, the picker and the comment box keep their input on screen', async () => {
  const run = await open(basic, { send: true, width: 40, height: 20 })
  await run.type('<ctrl-p>rea')
  run.app.resize(20, 6)
  expect(run.screen()).toMatch(/│ rea/)
  await run.type('<esc>jjchello comment text')
  run.app.resize(10, 4)
  const lines = run.screen().split('\n')
  // The top border, the line with the cursor at the end of the text, and the bottom border.
  expect(lines[0]).toMatch(/╭/)
  expect(lines[1]).toMatch(/│ t/)
  expect(lines[2]).toMatch(/╰/)
})

it('ctrl-c quits', async () => {
  const run = await open(log)
  await run.type('<ctrl-c>')
  expect(run.app.quit).toBe('quit')
})

/** Generates numbered hunk context lines from `from` through `to`. */
const ctx = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => ` line ${from + i}\n`).join('')

/** Installs a paused refresh handler that loads `next` when the returned callback is called. */
function refreshTo(run: Awaited<ReturnType<typeof open>>, next: string) {
  let finish!: () => void
  run.refresh = () =>
    new Promise((done) => {
      finish = () => {
        run.app.update(parsePatch(next, 4))
        done(undefined)
      }
    })
  return () => finish()
}

it('a comment box opened while r runs stays on its line, which r can renumber', async () => {
  const twenty = file(
    'f.txt',
    `@@ -1,20 +1,20 @@\n${ctx(1, 9)}-line 10\n+line ten\n${ctx(11, 20)}`,
  )
  // Insert a line at the top, shifting "line ten" from line 10 to line 11.
  const shifted = file(
    'f.txt',
    `@@ -1,20 +1,21 @@\n+new first line\n${ctx(1, 9)}-line 10\n+line ten\n${ctx(11, 20)}`,
  )
  const run = await open(twenty, { send: true, height: 30 })
  const v = run.app.view
  while (v.cursorRow.left?.text !== 'line ten') v.key('j')
  const finish = refreshTo(run, shifted)
  run.app.key('r')
  run.app.key('c')
  for (const k of 'about ten') run.app.key(k === ' ' ? 'space' : k)
  finish()
  await run.app.busy
  expect(v.cursorRow.left?.text).toBe('line ten')
  run.app.key('enter')
  await run.app.busy
  expect(run.sent[0]).toMatchObject({ lines: [11, 11], text: 'about ten' })
})

it('a search started while r runs goes on in the new diff', async () => {
  const long = file('f.txt', `@@ -1,60 +1,60 @@\n${ctx(1, 59)}-line 60\n+line sixty\n`)
  const short = file('f.txt', '@@ -1,2 +1,2 @@\n-line 1\n+line one\n line 2\n')
  const run = await open(long, { height: 20 })
  await run.type('G')
  const finish = refreshTo(run, short)
  run.app.key('r')
  run.app.key('/')
  finish()
  await run.app.busy
  await run.type('one')
  expect(run.app.view.cursorRow.left?.text).toBe('line one')
})

it('a mode change, and an empty file added, show their mode lines', async () => {
  const patch = [
    'diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n',
    'diff --git a/x.txt b/x.txt\nnew file mode 100644\nindex 0000000..e69de29\n',
  ].join('')
  const run = await open(patch, { height: 8 })
  expect(run.screen()).toMatchSnapshot()
})

it('the notice of a change on disk tells apart the commits of a git log -p', async () => {
  const run = await open(log)
  run.app.changed(parsePatch(log.replace('+TWO', '+Two')))
  expect(run.app.notice).toStrictEqual([
    'The diff changed on disk · 1 file · r refresh',
    'a.txt',
  ])
})

it('a wrapped line numbered 100000 or more is drawn whole, its gutter wider', async () => {
  const long = `${'a'.repeat(125)}XYZWV`
  const run = await open(
    file('big.txt', `@@ -99999,2 +99999,2 @@\n line 99999\n-old\n+${long}\n`),
    {
      height: 20,
    },
  )
  expect(run.screen().match(/a/g)).toHaveLength(125)
  expect(run.screen()).toContain('100000 +')
})

it('d, u, and space page through a line taller than the screen', async () => {
  const words = Array.from({ length: 1500 }, (_, i) => `w${i}`).join(' ')
  const run = await open(
    file('tall.txt', `@@ -1,3 +1,3 @@\n line 1\n-old\n+${words}\n line 3\n`),
    { height: 20 },
  )
  const s = run.app.view.screen
  const tall = s.rows.findIndex((_, i) => s.height(i) > 3 * s.body)
  s.moveTo(tall)
  expect(s.scroll).toEqual([tall, 0])
  const half = Math.floor(s.body / 2)
  await run.type('d')
  expect([s.cursor, s.scroll]).toEqual([tall, [tall, half]])
  expect(run.screen()).not.toContain('w0 ')
  await run.type('<space>')
  expect([s.cursor, s.scroll]).toEqual([tall, [tall, half + s.body]])
  await run.type('u')
  expect([s.cursor, s.scroll]).toEqual([tall, [tall, s.body]])
  // d keeps going half a screen at a time. The cursor leaves the line once the next one starts
  // on screen.
  const lines: number[] = []
  while (s.cursor === tall) {
    lines.push(s.scroll[1])
    run.app.key('d')
  }
  expect(lines).toEqual(lines.map((_, i) => s.body + i * half))
  expect(lines.at(-1)).toBeGreaterThan(s.height(tall) - s.body - half)
  expect(run.app.view.cursorRow.left?.text).toBe('line 3')
})

it('d and u page past a line taller than half the screen', async () => {
  const words = Array.from({ length: 200 }, (_, i) => `w${i}`).join(' ')
  const run = await open(
    file('tall.txt', `@@ -1,30 +1,30 @@\n-old\n+${words}\n${ctx(2, 30)}`),
    { height: 20 },
  )
  const s = run.app.view.screen
  const tall = s.rows.findIndex((_, i) => s.height(i) > s.body / 2)
  expect(s.height(tall)).toBeLessThan(s.body)
  s.moveTo(tall)
  await run.type('d')
  expect(s.cursor).toBeGreaterThan(tall)
  expect(s.scroll[0]).toBe(tall)
  expect(s.scroll[1]).toBeGreaterThan(0)
  await run.type('u')
  expect([s.cursor, s.scroll]).toEqual([tall, [0, 0]])
})

it('the comment box moves, deletes, and draws an emoji with a variation selector whole', () => {
  const area = new TextArea()
  area.insert('a⚠')
  // The variation selector arrives after the base emoji, as a terminal sends it, and joins it.
  area.insert('\uFE0F')
  // ⚠️ is two columns wide.
  expect(area.cursorAt(40)).toStrictEqual([0, 3])
  area.key('backspace', 40)
  expect(area.value).toBe('a')
})

it("the comment box's cursor on a wide character keeps the character whole", () => {
  const area = new TextArea()
  area.insert('界a')
  area.key('home', 40)
  const grid = new Grid(40, 3)
  drawEditor(grid, 0, 1, 40, 1, { area, canSend: true, canWrite: false }, 3)
  // Text starts at column 2: both cells of the wide character `界` get the cursor background.
  expect([grid.ch[40 + 2], grid.ch[40 + 3]]).toStrictEqual(['界', ''])
  expect(grid.bg[40 + 3]).toBe(colors.fg)
})

it('two images with the same name and size in bytes are sent as two images', () => {
  const images = new Images()
  const a = { name: 'logo.png', data: new Uint8Array([1, 2, 3]) }
  const b = { name: 'logo.png', data: new Uint8Array([4, 5, 6]) }
  expect(images.place(a, 4, 2)).not.toBe(images.place(b, 4, 2))
  expect(images.place({ ...a }, 4, 2)).toBe(images.place(a, 4, 2))
})

it('the file picker and the search prompt draw their cursor where it is in the text', async () => {
  const run = await open(basic, { width: 80, height: 20 })
  await run.type('<ctrl-p>ab<left>')
  let grid = run.app.draw()
  const y = run.app.rects.modal!.y + 1
  // Cursor sits on `b`, rendered as an inverted block in the foreground color.
  expect(grid.bg[y * grid.width + grid.text(y).indexOf('ab') + 1]).toBe(colors.fg)
  await run.type('<esc>/ab<left>')
  grid = run.app.draw()
  const last = grid.height - 1
  expect(grid.text(last)).not.toContain('▏')
  expect(grid.bg[last * grid.width + grid.text(last).indexOf('/ab') + 2]).toBe(colors.fg)
})

it('writes working-copy comments on Enter without --send, and preloads on open', async () => {
  let refreshed = 0
  const run = await open(basic, { write: true })
  run.refresh = async () => {
    refreshed++
    return undefined
  }
  // Cursor starts on header; jj lands on a context line, jjj on a deleted line.
  await run.type('jjc')
  expect(run.preloaded).toBe(1)
  expect(run.screen()).toContain('⏎ comment · alt-⏎ new line · esc cancel')
  await run.type('looks good<enter>')
  expect(run.written).toEqual([
    {
      file: 'src/lib.rs',
      afterLine: 1,
      lineText: 'fn one() {',
      text: 'looks good',
      lineCount: 1,
      quote: undefined,
    },
  ])
  expect(refreshed).toBe(1)
  // Deleted lines refuse file comments when --send is not configured.
  await run.type('jc')
  expect(run.app.view.editor).toBeUndefined()
  expect(run.app.view.message).toContain('new or context lines')
})

it('with both --send and working-copy comments, Enter sends and ctrl-s writes', async () => {
  const run = await open(basic, { send: true, write: true })
  await run.type('jjc')
  expect(run.screen()).toContain('⏎ send · ctrl-s write · alt-⏎ new line · esc cancel')
  await run.type('write this<ctrl-s>')
  expect(run.written).toHaveLength(1)
  expect(run.sent).toHaveLength(0)
  await run.type('csend this<enter>')
  expect(run.sent).toHaveLength(1)
  // On a deleted line, only --send is offered.
  await run.type('jc')
  expect(run.screen()).toContain('⏎ send · alt-⏎ new line · esc cancel')
  expect(run.screen()).not.toContain('ctrl-s write')
})

it('R resolves a <review> comment block from its open tag, body, or close tag', async () => {
  const run = await open(withReview, { write: true })
  const screen = run.screen()
  expect(screen).toContain('╭─ Comment ')
  expect(screen).toContain(' R resolve ─╮')
  expect(screen).toContain('│ why?')
  expect(screen).toContain('╰─')
  // Row 0: file header, 1: hunk header, 2: `const a = 1`, 3: `<review>`, 4: `why?`, 5: `</review>`, 6: `const b = 2`
  await run.type('jjR')
  expect(run.removed).toHaveLength(0)
  expect(run.app.view.message).toContain('R resolves')
  await run.type('jR') // on <review>
  await run.type('jR') // on comment body
  await run.type('jR') // on </review>
  await run.type('jR') // on const b = 2 (outside block)
  expect(run.removed).toEqual([
    { file: 'a.ts', line: 2 },
    { file: 'a.ts', line: 2 },
    { file: 'a.ts', line: 2 },
  ])
  // In read-only mode, the box still renders without offering R resolve.
  const ro = await open(withReview, { write: false })
  expect(ro.screen()).toContain('╭─ Comment ')
  expect(ro.screen()).not.toContain('R resolve')
})

it('C switches <review> blocks between boxes and raw lines, and R resolves either', async () => {
  const run = await open(withReview, { write: true })
  // Rows as in the R test above: the cursor goes to `// <review>`.
  await run.type('jjjC')
  const raw = run.screen()
  expect(raw).toContain('// <review>')
  expect(raw).toContain('// why?')
  expect(raw).toContain('// </review>')
  expect(raw).not.toContain('╭─ Comment')
  expect(run.app.view.note).toBe('raw comments')
  expect(run.app.view.screen.cursor).toBe(3)
  await run.type('jR') // on `// why?`
  expect(run.removed).toEqual([{ file: 'a.ts', line: 2 }])
  await run.type('C')
  expect(run.screen()).toContain('╭─ Comment ')
  expect(run.app.view.note).toBe('comment boxes')
  expect(run.app.view.screen.cursor).toBe(4)
})

it('starts with raw <review> lines when asked, and fits each box to its text', async () => {
  const body = 'y'.repeat(32)
  const long = withReview
    .replace('// <review>', `// <review on="${'x'.repeat(40)}">`)
    .replace('why?', `${body}?`)
  const run = await open(long, { width: 50, rawComments: true })
  const rows = () => run.screen().split('\n').slice(2, 8)
  // The open tag wraps onto a second row as a plain line.
  expect(rows()).toEqual([
    expect.stringContaining('const a = 1'),
    expect.stringContaining('// <review on="xxx'),
    expect.stringMatching(/^ +x+">/),
    expect.stringContaining(`// ${body}?`),
    expect.stringContaining('// </review>'),
    expect.stringContaining('const b = 2'),
  ])
  // As a box, it takes one row.
  await run.type('C')
  expect(rows()).toEqual([
    expect.stringContaining('const a = 1'),
    expect.stringContaining('╭─ Comment · "xxx'),
    expect.stringContaining(`│ ${body} │`),
    expect.stringContaining('│ ?'),
    expect.stringContaining('╰─'),
    expect.stringContaining('const b = 2'),
  ])
})

it('o edits the cursor line on the new side, and runs the diff again', async () => {
  let refreshed = 0
  const run = await open(basic, { write: true })
  run.refresh = async () => {
    refreshed++
    return undefined
  }
  // The file header, then ` fn one() {`, `-    1`, and `+    2`.
  await run.type('ojjojojo')
  expect(run.edited).toEqual([
    { file: 'src/lib.rs', line: 1 },
    { file: 'src/lib.rs', line: 1 },
    { file: 'src/lib.rs', line: 2 },
    { file: 'src/lib.rs', line: 2 },
  ])
  expect(refreshed).toBe(4)
  // A deleted line at the end of its hunk opens at the line before it.
  const last = await open(
    'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,2 @@\n a\n b\n-c\n',
    { write: true },
  )
  await last.type('jjjjo')
  expect(last.edited).toEqual([{ file: 'a.txt', line: 2 }])
  // A hunk header opens at the hunk's first new-side line, not line 1.
  const offset = await open(
    'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -10,2 +20,2 @@\n-old\n+new\n ctx\n',
    { write: true },
  )
  await offset.type('jo')
  expect(offset.edited).toEqual([{ file: 'a.txt', line: 20 }])
})

it('ignores a second o pressed while an edit is still running', async () => {
  const run = await open(basic, { write: true })
  const pending = Promise.withResolvers<string | undefined>()
  let calls = 0
  run.app.effects.edit = async (path, line) => {
    calls++
    run.edited.push({ file: path, line })
    return pending.promise
  }
  run.app.input({ type: 'key', name: 'o' })
  run.app.input({ type: 'key', name: 'o' })
  pending.resolve(undefined)
  await run.app.busy
  expect(calls).toBe(1)
  expect(run.edited).toEqual([{ file: 'src/lib.rs', line: 1 }])
})

it("o doesn't edit a deleted file, or a diff that doesn't end at the working copy", async () => {
  const deleted = await open(
    'diff --git a/a.txt b/a.txt\ndeleted file mode 100644\n--- a/a.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n',
    { write: true },
  )
  await deleted.type('jo')
  expect(deleted.edited).toEqual([])
  expect(deleted.app.view.message).toBe("Can't edit: the file is deleted")
  const run = await open(basic)
  await run.type('jjo')
  expect(run.edited).toEqual([])
  expect(run.app.view.message).toBe("Can't edit: diff doesn't end at the working copy")
})

it('showGenerated folds and labels generated files without re-folding manually opened ones', async () => {
  const run = await open(basic)
  run.app.view.showGenerated(['src/lib.rs'])
  expect(run.app.view.screen.foldedFiles[0]).toBe(true)
  expect(run.screen()).toContain('generated ')
  expect(run.screen()).not.toContain('fn one()')
  // Unfolding manually with e stays open even if showGenerated runs again (e.g. on refresh).
  await run.type('e')
  expect(run.app.view.screen.foldedFiles[0]).toBe(false)
  run.app.view.showGenerated(['src/lib.rs'])
  expect(run.app.view.screen.foldedFiles[0]).toBe(false)
  expect(run.screen()).toContain('fn one()')
})

it('showGenerated unfolds a file that is no longer generated', async () => {
  const run = await open(basic)
  // The pager folds a lockfile by name before git says its attributes opt it out.
  run.app.view.showGenerated(['src/lib.rs'])
  run.app.view.showGenerated([])
  expect(run.app.view.screen.foldedFiles[0]).toBe(false)
  expect(run.screen()).not.toContain('generated ')
  expect(run.screen()).toContain('fn one()')
})

it('renders binary PNGs inline with blank lines above and below when graphics are supported', async () => {
  const diff = [
    'diff --git a/dot.png b/dot.png',
    'new file mode 100644',
    'index 0000000..2222222',
    'Binary files /dev/null and b/dot.png differ',
    '',
  ].join('\n')
  const png = new Uint8Array(33)
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82])
  png.set([0, 0, 0, 16, 0, 0, 0, 32], 16) // 16×32 px → 2×2 cells at 8×16 px/cell
  const dot = picture('dot.png', png)

  const run = await open(diff, { width: 80, height: 10, graphics: true })
  const { cellsFor } = await import('./images.ts')
  run.app.view.setImageRenderer({ images: new Images(), cell: [8, 16], cellsFor })
  run.app.view.setInlineImage(run.app.patch.files[0]!, { new: dot })
  const lines = run.app.draw().lines()
  // Row 0: file header, 1: blank line above, 2: 'added' label, 3–4: 2-row image, 5: blank line below.
  expect(lines[0]).toContain('dot.png')
  expect(lines[1]!.slice(0, -1).trim()).toBe('')
  expect(lines[2]).toContain('added')
  expect(lines[3]).toContain('\u{10EEEE}')
  expect(lines[4]).toContain('\u{10EEEE}')
  expect(lines[5]!.slice(0, -1).trim()).toBe('')
  expect(lines.join('\n')).not.toContain('╭')

  // In split mode, an added image renders on the right side of the divider.
  const split = await open(diff, { width: 160, height: 10, graphics: true })
  split.app.view.setImageRenderer({ images: new Images(), cell: [8, 16], cellsFor })
  split.app.view.setInlineImage(split.app.patch.files[0]!, { new: dot })
  const splitLines = split.app.draw().lines()
  const div = splitLines[3]!.indexOf('│')
  expect(div).toBeGreaterThan(0)
  expect(splitLines[2]!.indexOf('added')).toBeGreaterThan(div)
  expect(splitLines[3]!.indexOf('\u{10EEEE}')).toBeGreaterThan(div)

  // Without graphics support, fall back to the regular Binary file note.
  const noGfx = await open(diff, { width: 80, height: 10, graphics: false })
  expect(noGfx.screen()).toContain('Binary file')
  expect(noGfx.screen()).not.toContain('\u{10EEEE}')
})

it('handles bracketed paste terminators split at every byte boundary and large pastes', () => {
  const end = '\x1b[201~'
  for (let cut = 1; cut < end.length; cut++) {
    const parser = new InputParser()
    const first = parser.feed(`\x1b[200~hello${end.slice(0, cut)}`)
    const second = parser.feed(`${end.slice(cut)}\x03`)
    expect([...first, ...second]).toEqual([
      { type: 'paste', text: 'hello' },
      { type: 'key', name: 'ctrl-c' },
    ])
  }
  const area = new TextArea()
  const big = 'a'.repeat(150_000)
  area.insert(big)
  expect(area.value.length).toBe(150_000)
})

it('ignores files-panel navigation when the patch is empty after a refresh', async () => {
  const run = await open(basic)
  run.app.update(parsePatch(''))
  await run.type('bjk')
  expect(run.app.quit).toBeUndefined()
  expect(run.screen()).toContain('The diff is empty')
})

it('escapes non-SGR control sequences on non-patch passthrough while preserving SGR and whitespace', () => {
  const colored = '\x1b[1;35mstatus\x1b[0m\tline 1\r\nline 2\n'
  expect(sanitizeTerminalOutput(colored)).toBe(colored)
  const osc52 = '\x1b]52;c;aGk=\x07\x1b[2J\x9b31m'
  const out = sanitizeTerminalOutput(osc52)
  expect(out).not.toContain('\x1b')
  expect(out).not.toContain('\x07')
  expect(out).not.toContain('\x9b')
  expect(out).toContain('␛]52;c;aGk=\\x07␛[2J\\x9b31m')
})
