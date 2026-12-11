/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Renders diff rows into a Grid: unified or side-by-side panels, gutters, wrapped lines with
// layered syntax, emphasis, and search highlights, inline comment boxes, and the scrollbar.
import { match } from 'ts-pattern'
import { BOLD, DIM, type Grid, type Style } from './grid.ts'
import type { Line, Patch } from './patch.ts'
import type { ReviewLine } from './payload.ts'
import { gutter, gutterWidth, headerText, type Row } from './rows.ts'
import type { TextArea } from './textarea.ts'
import { colors, style } from './theme.ts'
import { breaks, lineCount, toEdge } from './width.ts'

export interface Box {
  x: number
  w: number
}

/** Computes panel horizontal bounds within `width`, reserving column 0 for the cursor marker. */
export function panelBoxes(width: number, split: boolean): Box[] {
  const w = width - 1
  if (!split) return [{ x: 1, w }]
  const left = Math.floor((w - 1) / 2)
  return [
    { x: 1, w: left },
    { x: 2 + left, w: w - 1 - left },
  ]
}

// Looked up when drawn, since the theme can change.
const lineBg = (kind: Line['kind']) =>
  kind === 'add' ? colors.addBg : kind === 'del' ? colors.delBg : colors.bg
const emphBg = (kind: Line['kind']) =>
  kind === 'add' ? colors.addEmph : kind === 'del' ? colors.delEmph : colors.bg
const headerStyle = (kind: Exclude<Row['kind'], 'line'>): Style =>
  kind === 'file'
    ? style(colors.fileFg, colors.fileBg, BOLD)
    : kind === 'hunk'
      ? style(colors.hunkFg, colors.hunkBg)
      : kind === 'note'
        ? style(colors.gutterFg, colors.hunkBg)
        : style(colors.fg)

/** Returns the text displayed in `panel` of `row` (header text goes in panel 0). */
export function panelText(patch: Patch, row: Row, panel: 0 | 1): string {
  if (row.kind !== 'line') return panel ? '' : headerText(patch, row)
  return (panel ? row.right : row.left)?.text ?? ''
}

/** Minimum text columns required to wrap lines. Narrower panels, as on a very narrow terminal, clip
 * each line to a single screen row. */
const WRAP_COLUMNS = 4

/** Returns wrap offsets for `text` in `cols` text columns (no wrapping below WRAP_COLUMNS). */
export const wrapAt = (text: string, cols: number) =>
  cols < WRAP_COLUMNS ? [0] : breaks(text, cols)

/** Returns `review` if it applies to `l`, a line on the new side. */
const reviewOn = (review: ReviewLine | undefined, l: Line | undefined) =>
  l && l.kind !== 'del' && l.new > 0 ? review : undefined

/** Minimum width of a `<review>` box. Narrower panels draw each line as it is in the file. */
const BOX_COLUMNS = 10

/** Computes the wrapped height in screen rows of `row` at `width`, where `review` is the role of
 * its line in a `<review>` box, if it draws as one. */
export function measure(
  patch: Patch,
  row: Row,
  width: number,
  split: boolean,
  review?: ReviewLine,
): number {
  if (row.kind !== 'line') return lineCount(headerText(patch, row), width - 1)
  const boxes = panelBoxes(width, split)
  const text = (p: 0 | 1) => {
    const cols = boxes[p]!.w - gutterWidth(patch, split)
    if (cols < WRAP_COLUMNS) return 1
    // Match drawReviewBox, which draws each tag line as one border row and wraps the body inside it.
    const r = reviewOn(review, p ? row.right : row.left)
    if (r && cols - 1 >= BOX_COLUMNS)
      return r.kind === 'body' ? lineCount(r.text, cols - 5) : 1
    return lineCount(panelText(patch, row, p), cols)
  }
  return split ? Math.max(text(0), text(1)) : text(0)
}

/** Reports whether offset `at` falls inside any `[start, end)` pair in `ranges`. */
const within = (ranges: number[] | undefined, at: number) => {
  if (!ranges) return false
  for (let i = 0; i < ranges.length; i += 2)
    if (at >= ranges[i]! && at < ranges[i + 1]!) return true
  return false
}

/** Draws `text.slice(from, to)` layering syntax colors, word emphasis, and search matches over
 * `base`. */
export function printLayered(
  grid: Grid,
  x: number,
  y: number,
  end: number,
  text: string,
  from: number,
  to: number,
  base: Style,
  line?: Line,
  matches?: number[],
) {
  let col = x
  const cuts = new Set([from, to])
  // Snap style boundaries to grapheme edges so multi-code-unit graphemes are never split.
  const edge = toEdge(text)
  const widen = (r?: number[]) => (edge && r ? r.map((at, i) => edge(at, i % 2 === 1)) : r)
  const emphasis = widen(line?.emphasis)
  const found = widen(matches)
  // Syntax spans as [end, color, attributes] triples.
  let syntax = line?.syntax ?? []
  if (edge) syntax = syntax.map((n, i) => (i % 3 ? n : edge(n, true)))
  const cut = (at: number) => at > from && at < to && cuts.add(at)
  for (let i = 0; i < syntax.length; i += 3) cut(syntax[i]!)
  for (const r of [emphasis, found]) for (const at of r ?? []) cut(at)
  const sorted = [...cuts].toSorted((a, b) => a - b)
  for (let k = 0; k + 1 < sorted.length; k++) {
    const a = sorted[k]!
    let [fg, attr] = [base.fg, base.attr ?? 0]
    for (let i = 0; i < syntax.length; i += 3) {
      if (a < syntax[i]!) {
        if (syntax[i + 1]! >= 0) fg = syntax[i + 1]!
        attr |= syntax[i + 2]!
        break
      }
    }
    let bg = within(emphasis, a) ? emphBg(line!.kind) : base.bg
    if (within(found, a)) [fg, bg] = [colors.matchFg, colors.matchBg]
    col = grid.print(col, y, text.slice(a, sorted[k + 1]), { fg, bg, attr }, end)
  }
  return col
}

/** Averages two 0xRRGGBB colors channel-wise. */
const mix = (a: number, b: number) => (((a >> 1) & 0x7f7f7f) + ((b >> 1) & 0x7f7f7f)) | 0

export interface RowDraw {
  split: boolean
  width: number
  cursor: boolean
  selected: boolean
  matches?: number[][]
  /** Whether a file or hunk header is marked viewed (drawn dimmed, with a trailing check). */
  viewed?: boolean
  /** Whether a file header is a generated file (lockfile or `linguist-generated`). */
  generated?: boolean
  /** Whether the new-side line is part of a `<review>…</review>` block. */
  review?: ReviewLine
  /** Whether `R` can resolve `<review>` blocks in this file. */
  canResolve?: boolean
}

/** Draws wrapped sub-line `sub` of `row` at `(x0, y)`. */
export function drawRow(
  grid: Grid,
  x0: number,
  y: number,
  patch: Patch,
  row: Row,
  sub: number,
  d: RowDraw,
) {
  // oxlint-disable-next-line no-array-fill-with-reference-type -- Grid#fill, not Array#fill
  grid.fill({ x: x0, y, w: d.width, h: 1 }, style(colors.fg))
  if (d.selected || (d.cursor && sub === 0))
    grid.set(x0, y, '▌', style(d.cursor && sub === 0 ? colors.cursor : colors.hunkFg))
  if (row.kind !== 'line') {
    const text = headerText(patch, row)
    const base = headerStyle(row.kind)
    if (d.viewed) base.attr = (base.attr ?? 0) | DIM
    // oxlint-disable-next-line no-array-fill-with-reference-type -- Grid#fill, not Array#fill
    grid.fill({ x: x0 + 1, y, w: d.width - 1, h: 1 }, base)
    const at = breaks(text, d.width - 1)
    if (sub < at.length)
      printLayered(
        grid,
        x0 + 1,
        y,
        x0 + d.width,
        text,
        at[sub]!,
        at[sub + 1] ?? text.length,
        base,
        undefined,
        d.matches?.[0],
      )
    if (sub === 0) {
      let right = x0 + d.width
      if (d.viewed) {
        right -= 2
        grid.print(right, y, ' ✓', base)
      }
      if (d.generated && right - (x0 + 1) > 12) {
        const tag = d.viewed ? ' generated' : ' generated '
        grid.print(right - tag.length, y, tag, style(colors.muted, base.bg))
      }
    }
    return
  }
  panelBoxes(d.width, d.split).forEach((box, i) => {
    const p = i as 0 | 1
    const l = p ? row.right : row.left
    const isReview = Boolean(reviewOn(d.review, l))
    const lineColor = isReview ? colors.bg : l ? lineBg(l.kind) : colors.bg
    // A selected line blends 75% toward selectBg so it stands out clearly on red/green lines too.
    const bg = !d.selected
      ? lineColor
      : lineColor === colors.bg
        ? colors.selectBg
        : mix(mix(lineColor, colors.selectBg), colors.selectBg)
    const x = x0 + box.x
    // oxlint-disable-next-line no-array-fill-with-reference-type -- Grid#fill, not Array#fill
    grid.fill({ x, y, w: box.w, h: 1 }, style(colors.fg, bg))
    const g =
      sub === 0 ? gutter(patch, l, p, d.split) : ' '.repeat(gutterWidth(patch, d.split))
    grid.print(x, y, g, style(isReview ? colors.cursor : colors.gutterFg, bg), x + box.w)
    if (!l) return
    const bx = x + g.length
    const bw = box.w - g.length - 1
    if (isReview && d.review && bw >= BOX_COLUMNS) {
      drawReviewBox(grid, bx, y, bw, d.review, sub, Boolean(d.canResolve), d.selected)
      return
    }
    const at = wrapAt(l.text, box.w - g.length)
    if (sub < at.length)
      printLayered(
        grid,
        bx,
        y,
        x + box.w,
        l.text,
        at[sub]!,
        at[sub + 1] ?? l.text.length,
        style(colors.fg, bg),
        l,
        d.matches?.[p],
      )
  })
  if (d.split)
    grid.set(x0 + panelBoxes(d.width, true)[1]!.x - 1, y, '│', style(colors.gutterFg))
}

function drawReviewBox(
  grid: Grid,
  x: number,
  y: number,
  w: number,
  review: ReviewLine,
  sub: number,
  canResolve: boolean,
  selected: boolean,
) {
  const boxBg = selected ? mix(colors.hunkBg, colors.selectBg) : colors.hunkBg
  const border = style(colors.cursor, boxBg)
  // oxlint-disable-next-line no-array-fill-with-reference-type -- Grid#fill, not Array#fill
  grid.fill({ x, y, w, h: 1 }, style(colors.fg, boxBg))
  match(review)
    .with({ kind: 'open' }, ({ title }) => {
      if (sub > 0) return
      grid.print(x, y, `╭${'─'.repeat(Math.max(0, w - 2))}╮`, border, x + w)
      const hint = canResolve ? ' R resolve ' : ''
      const hintX = x + w - 2 - hint.length
      const titleEnd = hint ? Math.min(hintX - 1, x + w - 2) : x + w - 2
      if (titleEnd > x + 3)
        grid.print(x + 2, y, ` ${title} `, style(colors.cursor, boxBg, BOLD), titleEnd)
      if (hint && hintX > x + 2)
        grid.print(hintX, y, hint, style(colors.cursor, boxBg), x + w - 1)
    })
    .with({ kind: 'close' }, () => {
      if (sub > 0) return
      grid.print(x, y, `╰${'─'.repeat(Math.max(0, w - 2))}╯`, border, x + w)
    })
    .with({ kind: 'body' }, ({ text }) => {
      grid.set(x, y, '│', border)
      grid.set(x + w - 1, y, '│', border)
      const at = wrapAt(text, Math.max(1, w - 4))
      if (sub < at.length)
        grid.print(
          x + 2,
          y,
          text.slice(at[sub]!, at[sub + 1] ?? text.length),
          style(colors.fg, boxBg),
          x + w - 2,
        )
    })
    .exhaustive()
}

export const editorHint = '⏎ send · alt-⏎ new line · esc cancel'

/** Maximum wrapped error lines shown inside a comment box before truncating. */
const ERROR_LINES = 5

/** State for an inline comment editor: text buffer, available submission modes, in-flight state,
 * and wrapped error lines. */
export interface Editor {
  area: TextArea
  canSend: boolean
  canWrite: boolean
  title?: string
  error?: string[]
  submitting?: 'send' | 'write'
}

export function editorHintFor(
  e: Pick<Editor, 'canSend' | 'canWrite' | 'submitting'>,
): string {
  if (e.submitting === 'send') return 'sending…'
  if (e.submitting === 'write') return 'writing…'
  if (e.canSend && e.canWrite) return '⏎ send · ctrl-s write · alt-⏎ new line · esc cancel'
  if (e.canWrite) return '⏎ comment · alt-⏎ new line · esc cancel'
  return editorHint
}

/** Wraps `error` to `width` columns, capping at ERROR_LINES with a trailing ` …` if truncated. */
export function errorLines(error: string, width: number): string[] {
  const lines = error
    .trim()
    .split('\n')
    .flatMap((l) => {
      const at = breaks(l, width)
      return at.map((s, i) => l.slice(s, at[i + 1]))
    })
  if (lines.length <= ERROR_LINES) return lines
  const last = lines[ERROR_LINES - 1]!
  return [
    ...lines.slice(0, ERROR_LINES - 1),
    `${last.slice(0, Math.max(0, last.length - 2))} …`,
  ]
}

/** Draws one row (`line` of `lines`) of an inline comment box: rounded frame, wrapped text with
 * block cursor, and any trailing send error. */
export function drawEditor(
  grid: Grid,
  x: number,
  y: number,
  w: number,
  line: number,
  e: Editor,
  lines: number,
) {
  const border = style(colors.hunkFg)
  const inner = editorInner(w)
  const rows = e.area.rows(inner)
  const [cr, cc] = e.area.cursorAt(inner)
  if (line === 0 || line === lines - 1) {
    const top = line === 0
    // oxlint-disable-next-line no-array-fill-with-reference-type -- Grid#fill, not Array#fill
    grid.fill({ x, y, w, h: 1 }, border)
    for (let i = x + 1; i < x + w - 1; i++) grid.set(i, y, '─', border)
    grid.set(x, y, top ? '╭' : '╰', border)
    grid.set(x + w - 1, y, top ? '╮' : '╯', border)
    const hint = editorHintFor(e)
    if (top) grid.print(x + 2, y, ` ${e.title ?? 'New comment'} `, border, x + w - 1)
    else
      grid.print(
        Math.max(x + 2, x + w - 4 - hint.length),
        y,
        ` ${hint} `,
        border,
        x + w - 1,
      )
    return
  }
  // When clipped to a short viewport, scroll the text rows so the cursor stays visible.
  const r = line - 1 + Math.max(0, cr - (lines - 3))
  // oxlint-disable-next-line no-array-fill-with-reference-type -- Grid#fill, not Array#fill
  grid.fill({ x, y, w, h: 1 }, style(colors.fg))
  grid.set(x, y, '│', border)
  grid.set(x + w - 1, y, '│', border)
  if (r >= rows.length) {
    grid.print(x + 2, y, e.error?.[r - rows.length] ?? '', style(colors.error), x + w - 2)
    return
  }
  const [s, end] = rows[r]!
  grid.print(
    x + 2,
    y,
    e.area.chars.slice(s, end).join('').replace(/\n/g, ''),
    style(colors.fg),
    x + w - 2,
  )
  if (r === cr && !e.submitting) grid.cursor(x + 2 + cc, y, style(colors.bg, colors.fg))
}

/** Usable text width inside a comment box of width `w`, leaving 1 column for an end-of-line
 * cursor. */
export const editorInner = (w: number) => Math.max(1, w - 5)

/** Draws the vertical scrollbar with the visible-range thumb and search-match ticks. */
export function drawScrollbar(
  grid: Grid,
  x: number,
  y0: number,
  h: number,
  matches: boolean[],
  thumb: [number, number],
) {
  for (let y = 0; y < h; y++) {
    const on = y >= thumb[0] && y < thumb[1]
    grid.set(
      x,
      y0 + y,
      matches[y] ? '▐' : on ? '┃' : '│',
      style(matches[y] ? colors.cursor : colors.gutterFg, on ? colors.selectBg : colors.bg),
    )
  }
}
