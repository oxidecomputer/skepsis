/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Lays out marked tokens into styled terminal lines at a given width: headings, paragraphs (with
// emphasis, code spans, and wrapped links keeping their URL on each run), lists, block quotes,
// tables, rules, syntax-highlighted fenced code, and cell-block images. Imported lazily with the
// preview.
import { Lexer, type Token, type Tokens } from 'marked'
import { BOLD, ITALIC, STRIKE, UNDERLINE, type Style } from './grid.ts'
import { colors, style } from './theme.ts'
import { cellWidth, graphemes, stringWidth } from './width.ts'

export interface Run {
  text: string
  style: Style
}

export interface DocLine {
  runs: Run[]
  /** Full-line background color (used for code blocks). */
  bg?: number
  /** True when this line soft-wraps from the preceding line. */
  soft?: boolean
  /** One row of an image block. */
  image?: { key: number; row: number; cols: number }
}

export interface Hooks {
  /** Returns per-line Line.syntax spans for fenced code if a lexer is loaded. */
  code(text: string, lang: string): number[][] | undefined
  /** Resolves a standalone image paragraph to a cell block or fallback text. */
  image(src: string, alt: string): { key: number; cols: number; rows: number } | string
  /** Resolves a link href to an absolute URL. */
  link(href: string): string
}

/** Default text style refreshed at the start of each layout call for the active theme. */
let base: Style

/** Resolves a link URL, rejecting targets containing control characters that could terminate or
 * inject OSC 8 escape sequences. */
const linkTo = (href: string, h: Hooks) =>
  // oxlint-disable-next-line no-control-regex -- control characters are what it looks for
  /[\x00-\x1f\x7f-\x9f]/.test(href) ? undefined : h.link(href)

function inline(tokens: Token[] | undefined, s: Style, h: Hooks, out: Run[] = []): Run[] {
  for (const t of tokens ?? []) {
    const withAttr = (attr: number, fg = s.fg) => ({ ...s, fg, attr: (s.attr ?? 0) | attr })
    switch (t.type) {
      case 'strong':
        inline(t.tokens, withAttr(BOLD), h, out)
        break
      case 'em':
        inline(t.tokens, withAttr(ITALIC), h, out)
        break
      case 'del':
        inline(t.tokens, withAttr(STRIKE), h, out)
        break
      case 'codespan':
        out.push({ text: unescape(t.text), style: { ...s, fg: colors.code } })
        break
      case 'link':
        inline(
          t.tokens,
          { ...withAttr(UNDERLINE, colors.link), link: linkTo(t.href, h) },
          h,
          out,
        )
        break
      case 'image':
        out.push({
          text: `▣ ${t.text || t.href}`,
          style: { ...withAttr(0, colors.link), link: linkTo(t.href, h) },
        })
        break
      case 'br':
        out.push({ text: '\n', style: s })
        break
      case 'text':
        if ('tokens' in t && t.tokens) inline(t.tokens, s, h, out)
        else out.push({ text: unescape(t.text).replace(/\n/g, ' '), style: s })
        break
      default:
        out.push({
          text: unescape((t as Tokens.Generic).text ?? (t as Tokens.Generic).raw),
          style: s,
        })
    }
  }
  return out
}

const entities: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'",
}
const unescape = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => entities[e]!)

/** Word-wraps `runs` to `width`, prefixing the first line with `first` and continuations with
 * `rest`. */
export function wrap(
  runs: Run[],
  width: number,
  first: Run[] = [],
  rest: Run[] = first,
): DocLine[] {
  const lines: DocLine[] = []
  let line: Run[] = [...first]
  let col = widthOf(first)
  let space: Run | undefined
  const indent = widthOf(rest)
  // Replace the last run instead of mutating it, since it may come from `rest` and be shared across
  // lines.
  const push = (r: Run) => {
    const last = line.at(-1)
    if (last && last.style === r.style)
      line[line.length - 1] = { ...r, text: last.text + r.text }
    else line.push(r)
  }
  const newline = (soft: boolean) => {
    lines.push({ runs: line, soft: lines.length > 0 && soft })
    line = [...rest]
    col = indent
    space = undefined
  }
  for (const run of runs) {
    for (const piece of run.text.split(/( +|\n)/)) {
      if (!piece) continue
      if (piece === '\n') {
        newline(false)
        continue
      }
      if (piece[0] === ' ') {
        if (col > indent || lines.length === 0) space = { text: ' ', style: run.style }
        continue
      }
      const w = stringWidth(piece)
      if (col + (space ? 1 : 0) + w > width && col > indent) newline(true)
      if (space && col > indent) {
        push(space)
        col++
      }
      space = undefined
      // A word wider than a line is split where the line ends.
      for (const g of w > width - indent ? graphemes(piece) : [piece]) {
        const gw = w > width - indent ? cellWidth(g) : w
        if (col + gw > width && col > indent) newline(true)
        push({ text: g, style: run.style })
        col += gw
      }
    }
  }
  lines.push({ runs: line, soft: lines.length > 0 })
  if (lines.length === 1) lines[0]!.soft = false
  return lines
}

const widthOf = (runs: Run[]) => runs.reduce((w, r) => w + stringWidth(r.text), 0)

/** Lay out Markdown text at `width` columns. */
export function layout(md: string, width: number, h: Hooks): DocLine[] {
  const out: DocLine[] = []
  base = style(colors.fg)
  blocks(new Lexer({ gfm: true }).lex(md), width, h, out, [], [])
  while (out.length && !out.at(-1)!.runs.length) out.pop()
  return out
}

const gap = (out: DocLine[]) =>
  out.length && out.at(-1)!.runs.some((r) => r.text.trim()) && out.push({ runs: [] })

function blocks(
  tokens: Token[],
  width: number,
  h: Hooks,
  out: DocLine[],
  first: Run[],
  rest: Run[],
) {
  let prefix = first
  const add = (lines: DocLine[]) => {
    out.push(...lines)
    prefix = rest
  }
  for (const t of tokens) {
    switch (t.type) {
      case 'heading': {
        const attr = BOLD | (t.depth === 1 ? UNDERLINE : 0)
        gap(out)
        add(
          wrap(
            inline(t.tokens, style(colors.heading, colors.bg, attr), h),
            width,
            prefix,
            rest,
          ),
        )
        out.push({ runs: [] })
        break
      }
      case 'paragraph': {
        const only =
          t.tokens?.length === 1 && t.tokens[0]!.type === 'image'
            ? (t.tokens[0] as Tokens.Image)
            : undefined
        if (only) {
          const img = h.image(only.href, only.text)
          if (typeof img === 'string')
            add(wrap([{ text: img, style: style(colors.quote) }], width, prefix, rest))
          else
            for (let row = 0; row < img.rows; row++)
              add([
                {
                  runs: [...(row ? rest : prefix)],
                  image: { key: img.key, row, cols: img.cols },
                },
              ])
        } else add(wrap(inline(t.tokens, base, h), width, prefix, rest))
        if (!rest.length) out.push({ runs: [] })
        break
      }
      case 'text':
        add(wrap(inline((t as Tokens.Text).tokens ?? [t], base, h), width, prefix, rest))
        break
      case 'list': {
        let n = typeof t.start === 'number' ? t.start : 1
        for (const item of (t as Tokens.List).items) {
          const bullet = item.task
            ? item.checked
              ? '☑ '
              : '☐ '
            : t.ordered
              ? `${n++}. `
              : '• '
          const mark = { text: bullet, style: style(colors.gutterFg) }
          const pad = { text: ' '.repeat(stringWidth(bullet)), style: base }
          blocks(
            item.tokens.filter((x) => x.type !== 'checkbox'),
            width,
            h,
            out,
            [...prefix, mark],
            [...rest, pad],
          )
          prefix = rest
        }
        if (!rest.length) out.push({ runs: [] })
        break
      }
      case 'blockquote': {
        const bar = { text: '│ ', style: style(colors.quote) }
        const lines: DocLine[] = []
        blocks(t.tokens ?? [], width, h, lines, [...prefix, bar], [...rest, bar])
        while (
          lines.length &&
          lines.at(-1)!.runs.length <= rest.length + 1 &&
          !lines
            .at(-1)!
            .runs.slice(rest.length + 1)
            .some((r) => r.text.trim())
        )
          lines.pop()
        for (const l of lines)
          for (const r of l.runs)
            if (r.style !== bar.style)
              r.style = {
                ...r.style,
                fg: r.style.fg === colors.fg ? colors.quote : r.style.fg,
                attr: (r.style.attr ?? 0) | ITALIC,
              }
        add(lines)
        out.push({ runs: [] })
        break
      }
      case 'code': {
        const text = (t as Tokens.Code).text
        const colored = h.code(text, (t as Tokens.Code).lang ?? '')
        text.split('\n').forEach((src, i) => {
          const runs: Run[] = []
          let at = 0
          const spans = colored?.[i] ?? [src.length, colors.fg, 0]
          for (let k = 0; k < spans.length; k += 3) {
            if (spans[k]! > at)
              runs.push({
                text: src.slice(at, spans[k]!),
                style: style(
                  spans[k + 1]! >= 0 ? spans[k + 1]! : colors.fg!,
                  colors.hunkBg,
                  spans[k + 2],
                ),
              })
            at = spans[k]!
          }
          for (const l of charWrap(runs, width - widthOf(rest) - 1))
            add([
              {
                runs: [
                  ...prefix,
                  { text: ' ', style: style(colors.fg, colors.hunkBg) },
                  ...l.runs,
                ],
                bg: colors.hunkBg,
                soft: l.soft,
              },
            ])
        })
        if (!rest.length) out.push({ runs: [] })
        break
      }
      case 'table':
        add(
          table(t as Tokens.Table, width - widthOf(rest), h).map((l) => ({
            runs: [...rest, ...l.runs],
            soft: l.soft,
          })),
        )
        out.push({ runs: [] })
        break
      case 'hr':
        add([
          {
            runs: [
              ...prefix,
              {
                text: '─'.repeat(Math.max(1, width - widthOf(rest))),
                style: style(colors.gutterFg),
              },
            ],
          },
        ])
        out.push({ runs: [] })
        break
      case 'space':
        break
      default:
        if ('raw' in t && t.raw.trim())
          add(
            wrap(
              [{ text: t.raw.trim(), style: style(colors.gutterFg) }],
              width,
              prefix,
              rest,
            ),
          )
    }
  }
}

/** Character-wraps `runs` to at most `width` columns (used for code blocks). */
function charWrap(runs: Run[], width: number): DocLine[] {
  const lines: DocLine[] = [{ runs: [] }]
  let col = 0
  for (const r of runs) {
    for (const g of graphemes(r.text)) {
      const w = cellWidth(g)
      if (col + w > width && col > 0) {
        lines.push({ runs: [], soft: true })
        col = 0
      }
      const line = lines.at(-1)!.runs
      if (line.at(-1)?.style === r.style) line.at(-1)!.text += g
      else line.push({ text: g, style: r.style })
      col += w
    }
  }
  return lines
}

/** Lays out a Markdown table with a header rule, sizing columns to their widest cell or scaling
 * them down to fit `width` with word-wrapped cells. */
function table(t: Tokens.Table, width: number, h: Hooks): DocLine[] {
  const rows = [t.header, ...t.rows].map((cells, i) =>
    cells.map((c) => inline(c.tokens, i ? base : style(colors.fg, colors.bg, BOLD), h)),
  )
  const n = t.header.length
  const want = Array.from({ length: n }, (_, c) =>
    Math.max(1, ...rows.map((r) => widthOf(r[c] ?? []))),
  )
  const room = Math.max(n, width - 3 * (n - 1))
  const total = want.reduce((a, b) => a + b, 0)
  // Narrow each column no further than 2 cells (enough for any grapheme), or its natural width if
  // that is less.
  const cols =
    total <= room
      ? want
      : want.map((w) => Math.max(Math.min(w, 2), Math.floor((w * room) / total)))
  const sep = { text: ' │ ', style: style(colors.gutterFg) }
  const out: DocLine[] = []
  rows.forEach((cells, i) => {
    const wrapped = cols.map((w, c) => wrap(cells[c] ?? [], w))
    const height = Math.max(...wrapped.map((w) => w.length))
    for (let k = 0; k < height; k++) {
      const runs: Run[] = []
      wrapped.forEach((w, c) => {
        if (c) runs.push(sep)
        const line = w[k]?.runs ?? []
        const pad = cols[c]! - widthOf(line)
        const align = t.align[c]
        const left = align === 'right' ? pad : align === 'center' ? Math.floor(pad / 2) : 0
        runs.push({ text: ' '.repeat(left), style: base }, ...line, {
          text: ' '.repeat(pad - left),
          style: base,
        })
      })
      out.push({ runs, soft: k > 0 })
    }
    if (i === 0)
      out.push({
        runs: [
          {
            text: cols.map((w) => '─'.repeat(w)).join('─┼─'),
            style: style(colors.gutterFg),
          },
        ],
      })
  })
  return out
}
