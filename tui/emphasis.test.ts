/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Word emphasis within changed lines. The tables are ported from delta (dandavison/delta, MIT
// licensed): `test_tokenize_*` and `test_infer_edits_*` in src/edits.rs and the alignment tests in
// src/align.rs. Emphasis is written inline as «changed».
import { expect, it } from 'vitest'
import { align, pairRun, pairs as rowsOf, tokenize, type Pair } from './emphasis.ts'
import type { Line } from './patch.ts'
import { colors } from './theme.ts'
import { graphemes } from './width.ts'
import { open } from './harness.ts'
import { parsePatch } from './patch.ts'
import { View } from './view.ts'

const line = (kind: 'del' | 'add', text: string): Line => ({ kind, text, old: 0, new: 0 })
const marked = (l: Line) => {
  let out = ''
  let at = 0
  const e = l.emphasis ?? []
  for (let i = 0; i < e.length; i += 2)
    [out, at] = [
      out + l.text.slice(at, e[i]) + '«' + l.text.slice(e[i], e[i + 1]) + '»',
      e[i + 1]!,
    ]
  return out + l.text.slice(at)
}

/** Pairs `removed` with `added` and returns emphasized strings plus paired index tuples. */
function edits(removed: string[], added: string[], maxDistance?: number) {
  const r = removed.map((t) => line('del', t))
  const a = added.map((t) => line('add', t))
  const pairs = pairRun(r, a, maxDistance)
  const index = (p: Pair) => [p[0] ? r.indexOf(p[0]) : null, p[1] ? a.indexOf(p[1]) : null]
  return { removed: r.map(marked), added: a.map(marked), pairs: pairs.map(index) }
}

it("tokenize, as delta's test_tokenize_0 to _6", () => {
  const cases: [string, string[]][] = [
    ['', []],
    [';', ['', ';']],
    [';;', ['', ';', ';']],
    [';;a', ['', ';', ';', 'a']],
    [';;ab;;', ['', ';', ';', 'ab', ';', ';']],
    ['aaa bbb', ['aaa', ' ', 'bbb']],
    [
      "fn coalesce_edits<'a, EditOperation>(",
      ['fn', ' ', 'coalesce_edits', '<', "'", 'a', ',', ' ', 'EditOperation', '>', '('],
    ],
    [
      'annotated_plus_lines.push(vec![(noop_insertion, plus_line)]);',
      [
        'annotated_plus_lines',
        '.',
        'push',
        '(',
        'vec',
        '!',
        '[',
        '(',
        'noop_insertion',
        ',',
        ' ',
        'plus_line',
        ')',
        ']',
        ')',
        ';',
      ],
    ],
    [
      '   let col = Color::from_str(s);',
      [
        '',
        ' ',
        ' ',
        ' ',
        'let',
        ' ',
        'col',
        ' ',
        '=',
        ' ',
        'Color',
        ':',
        ':',
        'from_str',
        '(',
        's',
        ')',
        ';',
      ],
    ],
    [
      ' (a, b) => format!("renamed: {} ⟶  {}"),',
      [
        '',
        ' ',
        '(',
        'a',
        ',',
        ' ',
        'b',
        ')',
        ' ',
        '=',
        '>',
        ' ',
        'format',
        '!',
        '(',
        '"',
        'renamed',
        ':',
        ' ',
        '{',
        '}',
        ' ',
        '⟶',
        ' ',
        ' ',
        '{',
        '}',
        '"',
        ')',
        ',',
      ],
    ],
  ]
  for (const [text, tokens] of cases)
    expect(tokenize(text), text).toStrictEqual(['', ...tokens])
})

const ops = (x: string, y: string) =>
  align([...graphemes(x)], [...graphemes(y)]).flatMap(([o, n]) => Array(n).fill('=-+'[o]))

it("align, as delta's src/align.rs tests (the operations; delta's distance figures are of its table, not ported)", () => {
  const cases: [string, string, string][] = [
    ['aaa', 'aba', '=-+='],
    ['ááb', 'áaa', '=--++'],
    ['kitten', 'sitting', '-+===-+=+'],
    ['saturday', 'sunday', '=--=-+==='],
    ['ab', 'ba', '-=+'], // a deletion, then a match, then an insertion, rather than the other way
    ['AABB', 'AB', '=--='], // deletions grouped
    ['AB', 'AABB', '=++='], // insertions grouped
    ['AAABBB', 'ACB', '=----+='], // both grouped
  ]
  for (const [x, y, expected] of cases)
    expect(ops(x, y).join(''), `${x} → ${y}`).toBe(expected)
})

it("delta's test_infer_edits_1 to _16", () => {
  // [removed, added, delta's max line distance, removed shown, added shown, pairs]
  const cases: [string[], string[], number, string[], string[], (number | null)[][]][] = [
    [['aaa'], ['aba'], 1, ['«aaa»'], ['«aba»'], [[0, 0]]],
    [['aaa ccc'], ['aba ccc'], 1, ['«aaa» ccc'], ['«aba» ccc'], [[0, 0]]],
    [['áaa'], ['ááb'], 1, ['«áaa»'], ['«ááb»'], [[0, 0]]],
    [['d.iteritems()'], ['d.items()'], 1, ['d.«iteritems»()'], ['d.«items»()'], [[0, 0]]],
    [
      ['á a a á a a á a a', 'á á b á á b á á b'],
      ['á á b á á c á á b'],
      0.66,
      ['á a a á a a á a a', 'á á b á á «b» á á b'],
      ['á á b á á «c» á á b'],
      [
        [0, null],
        [1, 0],
      ],
    ],
    [
      ['aaaa a aaa', 'bbbb b bbb', 'cccc c ccc'],
      ['bbbb ! bbb', 'dddd d ddd', 'cccc ! ccc'],
      0.66,
      ['aaaa a aaa', 'bbbb «b» bbb', 'cccc «c» ccc'],
      ['bbbb «!» bbb', 'dddd d ddd', 'cccc «!» ccc'],
      [
        [0, null],
        [1, 0],
        [null, 1],
        [2, 2],
      ],
    ],
    [
      [
        '    let mut i = 0;',
        '    for ((_, c0), (_, c1)) in s0.zip(s1) {',
        '        if c0 != c1 {',
        '            break;',
        '        } else {',
        '            i += c0.len();',
        '        }',
        '    }',
        '    i',
      ],
      [
        '    s0.zip(s1)',
        "        .take_while(|((_, c0), (_, c1))| c0 == c1) // TODO: Don't consume one-past-the-end!",
        '        .fold(0, |offset, ((_, c0), (_, _))| offset + c0.len())',
      ],
      0.5,
      [
        '    let mut i = 0;',
        '    for ((_, c0), (_, c1)) in s0.zip(s1) {',
        '        if c0 != c1 {',
        '            break;',
        '        } else {',
        '            i += c0.len();',
        '        }',
        '    }',
        '    i',
      ],
      [
        '    s0.zip(s1)',
        "        .take_while(|((_, c0), (_, c1))| c0 == c1) // TODO: Don't consume one-past-the-end!",
        '        .fold(0, |offset, ((_, c0), (_, _))| offset + c0.len())',
      ],
      [
        [0, null],
        [1, null],
        [2, null],
        [3, null],
        [4, null],
        [5, null],
        [6, null],
        [7, null],
        [8, null],
        [null, 0],
        [null, 1],
        [null, 2],
      ],
    ],
    [
      ["fn coalesce_edits<'a, EditOperation>("],
      ["fn coalesce_edits<'a, 'b, EditOperation>("],
      0.66,
      ["fn coalesce_edits<'a, EditOperation>("],
      ["fn coalesce_edits<'a, «'b, »EditOperation>("],
      [[0, 0]],
    ],
    [
      ['for _ in range(0, options["count"]):'],
      ['for _ in range(0, int(options["count"])):'],
      0.3,
      ['for _ in range(0, options["count"]):'],
      ['for _ in range(0, «int(»options["count"])«)»:'],
      [[0, 0]],
    ],
    [['a a'], ['a b a'], 1, ['a a'], ['a «b »a'], [[0, 0]]],
    [['a a'], ['a b b a'], 1, ['a a'], ['a «b b »a'], [[0, 0]]],
    [
      ['so it is safe to read the commit number from any one of them.'],
      ['so it is safe to read build info from any one of them.'],
      1,
      ['so it is safe to read «the commit number» from any one of them.'],
      ['so it is safe to read «build info» from any one of them.'],
      [[0, 0]],
    ],
    [
      ['    self.table[index] ='],
      ['    self.table[index] = candidates'],
      1,
      ['    self.table[index] ='],
      ['    self.table[index] =« candidates»'],
      [[0, 0]],
    ],
    [
      ['    (xxxxxxxxx, "build info"),'],
      ['    (xxxxxxxxx, "build"),'],
      1,
      ['    (xxxxxxxxx, "build« info»"),'],
      ['    (xxxxxxxxx, "build"),'],
      [[0, 0]],
    ],
    [
      ["'b '", '[element,]'],
      ["' b'", '[element],'],
      1,
      ["'«b» '", '[element«,»]'],
      ["' «b»'", '[element]«,»'],
      [
        [0, 0],
        [1, 1],
      ],
    ],
    [
      ['a b c d ', 'p '],
      ['x y c z ', 'q r'],
      1,
      ['«a b» c «d» ', '«p »'],
      ['«x y» c «z» ', '«q r»'],
      [
        [0, 0],
        [1, 1],
      ],
    ],
    [
      ['printf "%s\\n" s y y | git add -p &&'],
      ['test_write_lines s y y | git add -p &&'],
      1,
      ['«printf "%s\\n"» s y y | git add -p &&'],
      ['«test_write_lines» s y y | git add -p &&'],
      [[0, 0]],
    ],
    [
      ['a a a a a a b b b'],
      ['c a a a a a a c c'],
      1,
      ['a a a a a a «b b b»'],
      ['«c »a a a a a a «c c»'],
      [[0, 0]],
    ],
  ]
  for (const [removed, added, max, shownRemoved, shownAdded, pairs] of cases) {
    expect(edits(removed, added, max), removed.join(' / ')).toStrictEqual({
      removed: shownRemoved,
      added: shownAdded,
      pairs,
    })
  }
})

it('at the default distance, a line that mostly changed is left unpaired, with no emphasis', () => {
  // delta's test_infer_edits_1 at 1.0 marks all of `aaa` and `aba`; at 0.6, as delta runs by
  // default, they are not a pair, so the whole lines are only red and green.
  expect(edits(['aaa'], ['aba'])).toStrictEqual({
    removed: ['aaa'],
    added: ['aba'],
    pairs: [
      [0, null],
      [null, 0],
    ],
  })
  expect(
    edits(['let total = sum(values);'], ['return cache.get(key) ?? miss();']).pairs,
  ).toStrictEqual([
    [0, null],
    [null, 0],
  ])
})

it('a rename within a line', () => {
  expect(
    edits(['    let width = measure(row);'], ['    let height = measure(row);']),
  ).toStrictEqual({
    removed: ['    let «width» = measure(row);'],
    added: ['    let «height» = measure(row);'],
    pairs: [[0, 0]],
  })
})

it('an inserted argument', () => {
  expect(edits(['draw(grid, row);'], ['draw(grid, row, cursor);']).added).toStrictEqual([
    'draw(grid, row«, cursor»);',
  ])
})

it('three removed lines against two added pair by similarity, not position', () => {
  const e = edits(
    [
      "import { a } from './a';",
      '// an unrelated comment about the old code',
      "import { b } from './b';",
    ],
    ["import { a, c } from './a';", "import { b } from './bee';"],
  )
  expect(e.pairs).toStrictEqual([
    [0, 0],
    [1, null],
    [2, 1],
  ])
  expect(e.added).toStrictEqual([
    "import { a«, c» } from './a';",
    "import { b } from './«bee»';",
  ])
  expect(e.removed[1]).toBe('// an unrelated comment about the old code')
})

it('a change of whitespace alone', () => {
  expect(edits(['f(a,b)'], ['f(a, b)'])).toStrictEqual({
    removed: ['f(a,b)'],
    added: ['f(a,« »b)'],
    pairs: [[0, 0]],
  })
  expect(edits(['\tx = 1'], ['    x = 1']).pairs).toStrictEqual([[0, 0]])
})

it('wide characters', () => {
  expect(edits(['名前 = 古い値'], ['名前 = 新しい値'])).toStrictEqual({
    removed: ['名前 = «古い値»'],
    added: ['名前 = «新しい値»'],
    pairs: [[0, 0]],
  })
  expect(edits(['label: 👍🏽 ok'], ['label: 👨‍👩‍👧 ok']).added).toStrictEqual(['label: «👨‍👩‍👧» ok'])
})

it("emphasis is drawn over the line's background, across a wrap", async () => {
  const patch = [
    'diff --git a/w.txt b/w.txt',
    '--- a/w.txt',
    '+++ b/w.txt',
    '@@ -1 +1 @@',
    '-the quick brown fox jumps over the lazy dog and keeps running far away',
    '+the quick brown fox jumps over the lazy cat and keeps running far away',
    '',
  ].join('\n')
  // With 13 columns of gutter and marker, text wraps after 30 characters inside `lazy dog`.
  const run = await open(patch, { width: 45, height: 10 })
  const grid = run.app.draw()
  const lines = grid.lines()
  const bgAt = (y: number, x: number) => grid.bg[y * grid.width + x]
  const y = lines.findIndex((l) => l.includes('+the quick'))
  const x = lines[y + 1]!.indexOf('cat')
  expect(x > 0, lines.join('\n')).toBeTruthy()
  for (let i = 0; i < 3; i++) expect(bgAt(y + 1, x + i)).toBe(colors.addEmph)
  expect(bgAt(y + 1, x + 3)).toBe(colors.addBg)
  const dy = lines.findIndex((l) => l.includes('-the quick'))
  expect(bgAt(dy + 1, lines[dy + 1]!.indexOf('dog'))).toBe(colors.delEmph)
  // A change that crosses the wrap is emphasized on both of its rows.
  const wide = patch.replace(
    '+the quick brown fox jumps over',
    '+the quick brown fox jumps under',
  )
  const run2 = await open(wide, { width: 42, height: 10 })
  const g2 = run2.app.draw()
  const l2 = g2.lines()
  const y2 = l2.findIndex((l) => l.includes('+the quick'))
  const end = l2[y2]!.lastIndexOf('u')
  expect(g2.bg[y2 * g2.width + end], l2.join('\n')).toBe(colors.addEmph)
  expect(g2.bg[(y2 + 1) * g2.width + l2[y2 + 1]!.search(/\S/)], l2.join('\n')).toBe(
    colors.addEmph,
  )
})

/** Parses a hunk body and returns [oldText, newText] pairs for side-by-side rows. */
const sides = (body: string) =>
  rowsOf(
    parsePatch(`diff --git a/n.txt b/n.txt\n--- a/n.txt\n+++ b/n.txt\n${body}`).hunks[0]!,
  ).map((p) => p.map((l) => l?.text ?? null))

it("side by side, a hunk's no-newline note goes on the side of the line before it", () => {
  const note = '\\ No newline at end of file'
  // Only the old side lacks it: the removed and added lines still pair.
  expect(
    sides(`@@ -1,2 +1,3 @@\n same\n-old last\n${note}\n+new last\n+more\n`),
  ).toStrictEqual([
    ['same', 'same'],
    ['old last', 'new last'],
    [note, 'more'],
  ])
  expect(sides(`@@ -1 +1 @@\n-line 2\n${note}\n+line 2 changed\n${note}\n`)).toStrictEqual([
    ['line 2', 'line 2 changed'],
    [note, note],
  ])
  // After a line both sides have, both lack it.
  expect(sides(`@@ -1,2 +1,2 @@\n-a = 1\n+a = 2\n last\n${note}\n`)).toStrictEqual([
    ['a = 1', 'a = 2'],
    ['last', 'last'],
    [note, note],
  ])
})

/** Generates a deterministic line of pseudo-random words of at least `chars` characters. */
const words = (seed: number, chars: number) => {
  let [s, x] = ['', seed]
  while (s.length < chars) {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    s += `w${x % 9973} `
  }
  return s
}
const file = (body: string) =>
  `diff --git a/f.ts b/f.ts\nindex 1111111..2222222 100644\n--- a/f.ts\n+++ b/f.ts\n${body}`

it('a rewrite of 400 long lines opens side by side in a moment', () => {
  const n = 400
  let body = `@@ -1,${n} +1,${n} @@\n`
  for (let i = 0; i < n; i++) body += `-  const ${words(i, 700)};\n`
  for (let i = 0; i < n; i++) body += `+  let ${words(i + 1e6, 700)};\n`
  const p = parsePatch(file(body))
  const start = performance.now()
  const { rows } = new View(p, 170, 40)
  // Without a limit on the work, about 2.5 s.
  expect(performance.now() - start).toBeLessThan(500)
  // The lines are unrelated, so each has a row of its own.
  expect(rows.filter((r) => r.kind === 'line')).toHaveLength(2 * n)
})

it('a file of 130,000 lines added opens side by side', () => {
  let body = '@@ -0,0 +1,130000 @@\n'
  for (let i = 0; i < 130_000; i++) body += `+row ${i}\n`
  expect(new View(parsePatch(file(body)), 170, 40).rows).toHaveLength(130_002)
})
