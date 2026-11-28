/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// The seam between the parsed patch and the rows: pairs removed and added lines and computes
// within-line change ranges (`Line.emphasis`). Ported from delta (src/edits.rs and src/align.rs in
// dandavison/delta, MIT licensed): lines are tokenized into words and single characters, and each
// removed line in turn is aligned against the added lines after the last pair, pairing with the
// first within distance 0.6. Unpaired lines receive no emphasis so unrelated replacements are not
// highlighted as word edits. Computed lazily per change run when first drawn. difftastic could
// supply the same pairs and ranges.
import type { Hunk, Line } from './patch.ts'
import { graphemes, stringWidth } from './width.ts'

export type Pair = [Line | undefined, Line | undefined]

/** delta's `--max-line-distance` default. */
export const MAX_DISTANCE = 0.6
/** Maximum added lines tested per removed line, and maximum tokens a line may have to be aligned at
 * all. Both keep a long run of unrelated lines from costing more than a frame. */
const WINDOW = 16
const MAX_TOKENS = 400
/** Maximum token-pair comparisons across one change run (~10 ms). Once exhausted, remaining removed
 * lines are left unpaired, as unrelated lines are. */
const BUDGET = 1_500_000

// Matches Rust's `\w` (delta's default `--word-diff-regex`). Lazily compiled because `\p{…}`
// regexes take a few ms to compile.
let words: RegExp | undefined

/** Splits a line into word tokens and single-grapheme non-word tokens. Matches delta's convention
 * of leading with `""`, plus a second `""` if the line does not start with a word. */
export function tokenize(line: string): string[] {
  words ??= /[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}]+/gu
  const tokens = ['']
  let at = 0
  for (const m of line.matchAll(words)) {
    if (at === 0 && m.index > 0) tokens.push('')
    for (const g of graphemes(line.slice(at, m.index))) tokens.push(g)
    tokens.push(m[0])
    at = m.index + m[0].length
  }
  if (at < line.length) {
    if (at === 0) tokens.push('')
    for (const g of graphemes(line.slice(at))) tokens.push(g)
  }
  return tokens
}

const NOOP = 0
const DEL = 1
const INS = 2

/** Needleman-Wunsch alignment matching delta: cost 2 per inserted or deleted token plus 1 to open
 * an edit run so edits group together. Returns run-length encoded `[op, count]` steps from the
 * start of both lines. */
export function align(x: string[], y: string[]): [number, number][] {
  const w = x.length + 1
  const n = w * (y.length + 1)
  const cost = new Float64Array(n)
  const parent = new Int32Array(n)
  const op = new Uint8Array(n)
  for (let i = 1; i < w; i++) [cost[i], op[i]] = [i * 2 + 1, DEL]
  for (let j = 1; j <= y.length; j++) [cost[j * w], op[j * w]] = [j * 2 + 1, INS]
  const mismatch = (p: number) => cost[p]! + 2 + (op[p] === NOOP ? 1 : 0)
  for (let i = 0; i < x.length; i++) {
    for (let j = 0; j < y.length; j++) {
      // Cell (i, j) is at j * w + i; x[i] and y[j] are at (i + 1, j + 1).
      const up = j * w + i + 1
      const left = (j + 1) * w + i
      const diag = j * w + i
      const here = left + 1
      // Ties go to the first: an insertion, then a deletion, then a match.
      let c = mismatch(up)
      let p = up
      let o = INS
      if (mismatch(left) < c) [c, p, o] = [mismatch(left), left, DEL]
      if (x[i] === y[j] && cost[diag]! < c) [c, p, o] = [cost[diag]!, diag, NOOP]
      cost[here] = c
      parent[here] = p
      op[here] = o
    }
  }
  const ops: number[] = []
  for (let cell = n - 1; ; cell = parent[cell]!) {
    ops.push(op[cell]!)
    if (parent[cell] === 0) break
  }
  ops.reverse()
  const merged: [number, number][] = []
  for (const o of ops) {
    if (merged.at(-1)?.[0] === o) merged.at(-1)![1]++
    else merged.push([o, 1])
  }
  return merged
}

const take = (tokens: string[], from: number, count: number) =>
  tokens.slice(from, from + count).join('')

const mark = (ranges: number[], from: number, to: number) => {
  if (to === from) return
  if (ranges.at(-1) === from) ranges[ranges.length - 1] = to
  else ranges.push(from, to)
}

/** Returns the changed ranges of a removed/added line pair, as alternating start and end offsets,
 * and their distance (changed display width divided by combined width, excluding leading and
 * trailing spaces). */
export function annotate(
  x: string[],
  y: string[],
): { del: number[]; ins: number[]; distance: number } {
  const del: number[] = []
  const ins: number[] = []
  let [xi, yi, xAt, yAt, numer, denom] = [0, 0, 0, 0, 0, 0]
  let [delPrev, insPrev] = [false, false]
  for (const [o, count] of align(x, y)) {
    if (o === DEL) {
      const s = take(x, xi, count)
      const width = stringWidth(s.trim())
      ;[numer, denom] = [numer + width, denom + width]
      mark(del, xAt, xAt + s.length)
      ;[xi, xAt, delPrev] = [xi + count, xAt + s.length, true]
    } else if (o === INS) {
      const s = take(y, yi, count)
      const width = stringWidth(s.trim())
      ;[numer, denom] = [numer + width, denom + width]
      mark(ins, yAt, yAt + s.length)
      ;[yi, yAt, insPrev] = [yi + count, yAt + s.length, true]
    } else {
      const s = take(x, xi, count)
      denom += 2 * stringWidth(s.trim())
      xi += count
      // Merge whitespace-only matches that sit between edits on both sides into the edits.
      if (
        s.trim() === '' &&
        delPrev &&
        insPrev &&
        (xi < x.length - 1 || yi < y.length - 1)
      ) {
        mark(del, xAt, xAt + s.length)
        mark(ins, yAt, yAt + s.length)
      }
      ;[yi, xAt, yAt, delPrev, insPrev] = [
        yi + count,
        xAt + s.length,
        yAt + s.length,
        false,
        false,
      ]
    }
  }
  return { del, ins, distance: denom > 0 ? numer / denom : 0 }
}

/** Pairs a run of removed lines with following added lines using delta's greedy order: each removed
 * line pairs with the first added line after the last pair that is within `maxDistance` and sets
 * `emphasis` on both. Returns paired and unpaired rows in side-by-side display order. */
export function pairRun(
  removed: Line[],
  added: Line[],
  maxDistance = MAX_DISTANCE,
): Pair[] {
  const out: Pair[] = []
  const tokens = new Map<Line, string[]>()
  const tokensOf = (l: Line) =>
    tokens.get(l) ?? (tokens.set(l, tokenize(l.text)), tokens.get(l)!)
  let next = 0
  let budget = BUDGET
  for (const r of removed) {
    r.emphasis = undefined
    const x = budget > 0 ? tokensOf(r) : []
    let found = -1
    for (
      let j = next;
      j < added.length && j < next + WINDOW && x.length <= MAX_TOKENS && budget > 0;
      j++
    ) {
      const y = tokensOf(added[j]!)
      if (y.length > MAX_TOKENS) continue
      budget -= x.length * y.length
      const a = annotate(x, y)
      if (a.distance <= maxDistance) {
        r.emphasis = a.del
        added[j]!.emphasis = a.ins
        found = j
        break
      }
    }
    if (found < 0) {
      out.push([r, undefined])
      continue
    }
    for (; next < found; next++) out.push([undefined, added[next]])
    out.push([r, added[found]])
    next = found + 1
  }
  for (; next < added.length; next++) out.push([undefined, added[next]])
  return out
}

interface Run {
  removed: Line[]
  added: Line[]
  /** Trailing no-newline notes (`\\ No newline at end of file`) for the old and new sides. */
  notes: Pair
  pairs?: Pair[]
}

const runsOf = new WeakMap<Hunk, Map<Line, Run>>()

/** Maps each changed line in `h` to its contiguous removed/added Run (cached per hunk). */
function runs(h: Hunk) {
  let byLine = runsOf.get(h)
  if (byLine) return byLine
  byLine = new Map()
  const ls = h.lines
  for (let i = 0; i < ls.length;) {
    if (ls[i]!.kind !== 'del' && ls[i]!.kind !== 'add') {
      i++
      continue
    }
    const run: Run = { removed: [], added: [], notes: [undefined, undefined] }
    for (; i < ls.length && ls[i]!.kind === 'del'; i++) run.removed.push(ls[i]!)
    if (run.removed.length && ls[i]?.kind === 'note') run.notes[0] = ls[i++]
    for (; i < ls.length && ls[i]!.kind === 'add'; i++) run.added.push(ls[i]!)
    if (run.added.length && ls[i]?.kind === 'note') run.notes[1] = ls[i++]
    for (const l of [...run.removed, ...run.added]) byLine.set(l, run)
  }
  runsOf.set(h, byLine)
  return byLine
}

/** Lazily pairs and emphasizes the change run containing `line`, returning its pairs. */
export function emphasize(h: Hunk, line: Line): Pair[] | undefined {
  const run = runs(h).get(line)
  if (run && !run.pairs) {
    const out =
      run.removed.length && run.added.length
        ? pairRun(run.removed, run.added)
        : [
            ...run.removed.map((l): Pair => [l, undefined]),
            ...run.added.map((l): Pair => [undefined, l]),
          ]
    // Place each side's no-newline note in the row immediately following that side's last line,
    // which has nothing on that side.
    for (const side of [0, 1] as const) {
      const note = run.notes[side]
      if (!note) continue
      const last = (side ? run.added : run.removed).at(-1)
      const at = out.findIndex((p) => p[side] === last) + 1
      if (at < out.length) out[at]![side] = note
      else out.push(side ? [undefined, note] : [note, undefined])
    }
    run.pairs = out
  }
  return run?.pairs
}

/** Converts a hunk into side-by-side line pairs (context paired with itself, change runs
 * paired). */
export function pairs(h: Hunk): Pair[] {
  const out: Pair[] = []
  for (let i = 0; i < h.lines.length;) {
    const l = h.lines[i]!
    const run = emphasize(h, l)
    if (!run) {
      out.push([l, l])
      i++
    } else {
      // Loop instead of out.push(...run), which overflows the call stack on runs of 100k+ lines.
      for (const p of run) out.push(p)
      i += run.length + run.filter(([a, b]) => a && b).length
    }
  }
  return out
}
