/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Row model for the diff view: one row per screen-wide item (file header, hunk header, blank
// separator, note, or patch text outside any file) or per diff line. Line rows hold `left` and,
// side by side, `right`. Source references are derived from those lines.
import { pairs } from './emphasis.ts'
import type { Line, Patch, Side } from './patch.ts'

export type RowKind = 'blank' | 'file' | 'hunk' | 'note' | 'text' | 'line'

export interface Row {
  kind: RowKind
  file: number
  /** Index into Patch.hunks; -1 outside a hunk. */
  hunk: number
  left?: Line
  /** Side by side only. */
  right?: Line
  /** Content for `text` rows (lines outside any file, such as commit headers) and `note` rows. */
  text?: string
}

export interface SourceRef {
  /** Index into Patch.files. */
  file: number
  side: Side
  line: number
}

export const isImage = (path: string) => /\.(png|jpe?g|gif|webp)$/i.test(path)

/** Builds the row list for a patch in unified or side-by-side layout. Blank rows separate files.
 * The cursor skips blank, note, and text rows. */
export function buildRows(patch: Patch, split: boolean): Row[] {
  const rows: Row[] = []
  patch.files.forEach((f, file) => {
    if (file > 0) rows.push({ kind: 'blank', file, hunk: -1 })
    for (const text of f.before ?? []) rows.push({ kind: 'text', file, hunk: -1, text })
    rows.push({ kind: 'file', file, hunk: -1 })
    if (f.binary)
      rows.push({
        kind: 'note',
        file,
        hunk: -1,
        text: isImage(f.path)
          ? 'Binary file: an image. m shows the old and new versions.'
          : 'Binary file',
      })
    else if (!f.hunks.length)
      for (const text of f.modes ?? []) rows.push({ kind: 'note', file, hunk: -1, text })
    for (const hunk of f.hunks) {
      rows.push({ kind: 'hunk', file, hunk })
      if (split)
        for (const [left, right] of pairs(patch.hunks[hunk]!))
          rows.push({ kind: 'line', file, hunk, left, right })
      else
        for (const left of patch.hunks[hunk]!.lines)
          rows.push({ kind: 'line', file, hunk, left })
    }
  })
  for (const text of patch.after ?? [])
    rows.push({ kind: 'text', file: patch.files.length - 1, hunk: -1, text })
  // Show a placeholder row when the diff is empty (for example, after refreshing once all changes
  // are reverted).
  if (!rows.length)
    rows.push({ kind: 'text', file: -1, hunk: -1, text: 'The diff is empty' })
  return rows
}

export const isStop = (r: Row) =>
  r.kind !== 'blank' && r.kind !== 'note' && r.kind !== 'text'

/** Returns the source line shown in `panel` of a line row, if any. */
export function refOf(row: Row, panel: 0 | 1, split: boolean): SourceRef | undefined {
  const l = panel ? row.right : row.left
  if (!l || l.kind === 'note') return undefined
  const side: Side = split ? (panel ? 'new' : 'old') : l.kind === 'del' ? 'old' : 'new'
  // Combined diffs have no line numbers on the old side (line 0).
  return l[side] ? { file: row.file, side, line: l[side] } : undefined
}

/** Returns a header row's text. */
export function headerText(patch: Patch, row: Row): string {
  if (row.text !== undefined) return row.text
  if (row.kind === 'file') return patch.files[row.file]!.label
  if (row.kind === 'hunk') return patch.hunks[row.hunk]!.header
  return ''
}

const num = (n: number, w: number) => (n ? String(n).padStart(w) : ' '.repeat(w))
const signs = { ctx: ' ', add: '+', del: '-', note: ' ' }

/** Formats the line-number gutter and diff sign (both numbers unified, one side by side). */
export function gutter(
  patch: Patch,
  l: Line | undefined,
  panel: 0 | 1,
  split: boolean,
): string {
  const d = patch.digits
  if (!l) return ' '.repeat(gutterWidth(patch, split))
  if (!split) return `${num(l.old, d)} ${num(l.new, d)} ${signs[l.kind]}`
  return `${num(panel ? l.new : l.old, d)} ${signs[l.kind]}`
}
export const gutterWidth = (patch: Patch, split: boolean) =>
  split ? patch.digits + 2 : 2 * patch.digits + 3
