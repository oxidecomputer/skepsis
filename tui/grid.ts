/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Cell grid for a single frame: one grapheme per cell (empty string in the trailing cell of a wide
// grapheme), 0xRRGGBB colors (-1 for terminal default), SGR attributes, and an optional OSC 8 link.
// Everything on screen is drawn into one of these, and term.ts diffs successive grids.
import { cellWidth, graphemes, stringWidth } from './width.ts'

export const BOLD = 1
export const ITALIC = 2
export const UNDERLINE = 4
export const DIM = 8
export const STRIKE = 16
export const REVERSE = 32

export interface Style {
  fg: number
  bg: number
  attr?: number
  link?: string
}

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export const inside = (r: Rect, x: number, y: number) =>
  x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h

const fade = (c: number) => {
  if (c < 0) return c
  const [r, g, b] = [c >> 16, (c >> 8) & 255, c & 255]
  const gray = (r + g + b) / 3
  const mix = (v: number) => Math.round((gray + (v - gray) * 0.3) * 0.45)
  return (mix(r) << 16) | (mix(g) << 8) | mix(b)
}

export class Grid {
  readonly width: number
  readonly height: number
  readonly ch: string[]
  readonly fg: Int32Array
  readonly bg: Int32Array
  readonly attr: Uint8Array
  readonly link: (string | undefined)[]

  constructor(width: number, height: number) {
    this.width = width
    this.height = height
    const n = width * height
    this.ch = Array.from({ length: n }, () => ' ')
    this.fg = new Int32Array(n).fill(-1)
    this.bg = new Int32Array(n).fill(-1)
    this.attr = new Uint8Array(n)
    this.link = Array.from<string | undefined>({ length: n })
  }

  /** Writes a grapheme of width `w` at (x, y), blanking any wide grapheme it partially overwrites
   * so no half-character remains. */
  set(x: number, y: number, ch: string, style: Style, w = 1) {
    if (x < 0 || y < 0 || x + w > this.width || y >= this.height) return
    const i = y * this.width + x
    if (this.ch[i] === '' && x > 0) this.ch[i - 1] = ' '
    const after = i + w
    if (x + w < this.width && this.ch[after] === '') this.ch[after] = ' '
    for (let k = 0; k < w; k++) {
      this.ch[i + k] = k ? '' : ch
      this.fg[i + k] = style.fg
      this.bg[i + k] = style.bg
      this.attr[i + k] = style.attr ?? 0
      this.link[i + k] = style.link
    }
  }

  /** Draws a cursor over the grapheme at (x, y) using `style`, preserving 2-column width. */
  cursor(x: number, y: number, style: Style) {
    const i = y * this.width + x
    const w = x + 1 < this.width && this.ch[i + 1] === '' ? 2 : 1
    this.set(x, y, this.ch[i] || ' ', style, w)
  }

  fill(r: Rect, style: Style) {
    for (let y = Math.max(0, r.y); y < Math.min(this.height, r.y + r.h); y++) {
      for (let x = Math.max(0, r.x); x < Math.min(this.width, r.x + r.w); x++)
        this.set(x, y, ' ', style)
    }
  }

  /** Draws `text` starting at (x, y), clipping before column `end`, and returns the next column. */
  print(x: number, y: number, text: string, style: Style, end = this.width): number {
    const stop = Math.min(end, this.width)
    let col = x
    for (const g of graphemes(text)) {
      const w = cellWidth(g)
      if (w === 0) continue
      if (col + w > stop) {
        while (col < stop) this.set(col++, y, ' ', style)
        break
      }
      this.set(col, y, g, style, w)
      col += w
    }
    return col
  }

  /** Fills `r` with `style` and draws a rounded border with an optional top-left title and
   * bottom-right hint. */
  frame(r: Rect, style: Style, border: Style, title = '', hint = '') {
    this.fill(r, style)
    const right = r.x + r.w - 1
    const bottom = r.y + r.h - 1
    for (let x = r.x + 1; x < right; x++) {
      this.set(x, r.y, '─', border)
      this.set(x, bottom, '─', border)
    }
    for (let y = r.y + 1; y < bottom; y++) {
      this.set(r.x, y, '│', border)
      this.set(right, y, '│', border)
    }
    this.set(r.x, r.y, '╭', border)
    this.set(right, r.y, '╮', border)
    this.set(r.x, bottom, '╰', border)
    this.set(right, bottom, '╯', border)
    if (title) this.print(r.x + 2, r.y, ` ${title} `, border, right)
    if (hint)
      this.print(
        Math.max(r.x + 2, right - 2 - stringWidth(hint)),
        bottom,
        ` ${hint} `,
        border,
        right,
      )
  }

  /** Sets the background color of columns [x0, x1) on row y. */
  paint(x0: number, x1: number, y: number, bg: number) {
    for (let x = Math.max(0, x0); x < Math.min(x1, this.width); x++)
      this.bg[y * this.width + x] = bg
  }

  /** Dim and desaturate every cell outside `keep`, as a backdrop under a modal box. */
  dim(keep: Rect) {
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        if (inside(keep, x, y)) continue
        const i = y * this.width + x
        this.fg[i] = fade(this.fg[i]!)
        this.bg[i] = fade(this.bg[i]!)
      }
    }
  }

  /** Returns the text of columns `from` to `to` of row y. */
  text(y: number, from = 0, to = this.width): string {
    return this.ch.slice(y * this.width + from, y * this.width + to).join('')
  }

  /** Returns each row's text with trailing spaces trimmed (used by tests). */
  lines(): string[] {
    return Array.from({ length: this.height }, (_, y) => this.text(y).trimEnd())
  }

  /** Renders rows 0..rows as SGR-styled lines for inline (non-fullscreen) output. */
  ansi(rows = this.height, cols = this.width): string {
    let out = ''
    for (let y = 0; y < rows; y++) {
      let style = ''
      for (let i = y * this.width; i < y * this.width + cols; i++) {
        const s = sgr(this.fg[i]!, this.bg[i]!, this.attr[i]!)
        if (s !== style) out += style = s
        out += this.ch[i]
      }
      out += '\x1b[0m\n'
    }
    return out
  }
}

const attrCodes: [number, string][] = [
  [BOLD, ';1'],
  [DIM, ';2'],
  [ITALIC, ';3'],
  [UNDERLINE, ';4'],
  [REVERSE, ';7'],
  [STRIKE, ';9'],
]

export function sgr(fg: number, bg: number, attr: number): string {
  let s = '\x1b[0'
  for (const [bit, code] of attrCodes) if (attr & bit) s += code
  if (fg >= 0) s += `;38;2;${fg >> 16};${(fg >> 8) & 255};${fg & 255}`
  if (bg >= 0) s += `;48;2;${bg >> 16};${(bg >> 8) & 255};${bg & 255}`
  return s + 'm'
}
