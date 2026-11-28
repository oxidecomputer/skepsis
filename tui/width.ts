/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Grapheme segmentation and terminal column-width calculation.
import { eastAsianWidth } from 'get-east-asian-width'

/** Lazily constructed because ICU takes about 3 ms to load. */
let segmenter: Intl.Segmenter | undefined
const printableAscii = /^[\x20-\x7e]*$/

/** Reports whether code point `c` is a zero-width control or formatting character (ZWSP–RLM,
 * LS–RLO, WJ–invisible plus, or BOM). */
const isZeroWidth = (c: number) =>
  c < 0x20 ||
  (c >= 0x7f && c < 0xa0) ||
  (c >= 0x200b && c <= 0x200f) ||
  (c >= 0x2028 && c <= 0x202e) ||
  (c >= 0x2060 && c <= 0x2064) ||
  c === 0xfeff

export const isAscii = (s: string) => printableAscii.test(s)

/** Reports whether code unit `c` forms a standalone grapheme when adjacent to other standalone code
 * units (characters below combining marks, punctuation, arrows, symbols, box drawing, and CJK
 * ideographs). */
const alone = (c: number) =>
  c < 0x300 ||
  (c >= 0x2010 && c <= 0x2027) ||
  (c >= 0x2030 && c <= 0x205e) ||
  (c >= 0x2190 && c <= 0x2bff) ||
  (c >= 0x4e00 && c <= 0x9fff)

const simple = (s: string) => {
  for (let i = 0; i < s.length; i++) if (!alone(s.charCodeAt(i))) return false
  return true
}

export function* graphemes(s: string): Generator<string> {
  if (simple(s)) yield* s
  else
    for (const { segment } of (segmenter ??= new Intl.Segmenter()).segment(s)) yield segment
}

/** Returns a function that snaps an offset inside a grapheme to its start (or its end when `end` is
 * true) so ranges cover whole graphemes. Returns undefined when every code unit in `s` is already a
 * standalone grapheme. */
export function toEdge(s: string): ((at: number, end: boolean) => number) | undefined {
  if (simple(s)) return undefined
  // Grapheme start and end boundaries indexed by UTF-16 offset.
  const starts = new Int32Array(s.length + 1)
  const ends = new Int32Array(s.length + 1).fill(s.length)
  let at = 0
  for (const g of graphemes(s)) {
    for (let i = at; i < at + g.length; i++) [starts[i], ends[i]] = [at, at + g.length]
    at += g.length
  }
  starts[s.length] = s.length
  return (i, end) => (starts[i] === i ? i : end ? ends[i]! : starts[i]!)
}

/** Returns the terminal column width of a single grapheme (0, 1, or 2). */
export function cellWidth(g: string): number {
  if (g.length === 1 && g >= ' ' && g <= '~') return 1
  const c = g.codePointAt(0)!
  if (isZeroWidth(c)) return 0
  // Emoji presentation (VS16) and flags (two regional indicators) are wide. Emoji that are wide
  // by default are wide in the East Asian Width table.
  if (g.includes('\uFE0F') || (c >= 0x1f1e6 && c <= 0x1f1ff && g.length > 2)) return 2
  return eastAsianWidth(c, { ambiguousAsWide: false })
}

/** Returns string offsets where each screen line of `text` starts when it wraps by character at
 * `width` columns. Always returns at least one offset. */
export function breaks(text: string, width: number): number[] {
  const cols = Math.max(1, width)
  const out = [0]
  if (isAscii(text)) {
    for (let i = cols; i < text.length; i += cols) out.push(i)
    return out
  }
  let col = 0
  let at = 0
  for (const g of graphemes(text)) {
    const w = cellWidth(g)
    if (col + w > cols && col > 0) {
      out.push(at)
      col = 0
    }
    col += w
    at += g.length
  }
  return out
}

/** Returns how many wrapped screen lines `text` occupies at `width` columns. */
export function lineCount(text: string, width: number): number {
  if (isAscii(text)) return Math.max(1, Math.ceil(text.length / Math.max(1, width)))
  return breaks(text, width).length
}

export function stringWidth(s: string): number {
  if (isAscii(s)) return s.length
  let w = 0
  for (const g of graphemes(s)) w += cellWidth(g)
  return w
}
