/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Builds --send comment payloads matching the web UI: line ranges, surrounding excerpts and changes
// from shared/lineContext.ts, and the file blob ID.
import type { SendInput } from '../core/send.ts'
import {
  lineChanges,
  lineContext,
  type Change,
  type LineSource,
} from '../shared/lineContext.ts'
import {
  BARE_COMMENT,
  isReviewBodyLine,
  REVIEW_CLOSE_TAG,
  REVIEW_COMMENT_SYNTAXES,
  REVIEW_OPEN_TAG,
  reviewOpenTagAttributes,
  reviewTagRegex,
  type CommentSyntax,
} from '../shared/reviewComments.ts'
import {
  parsePatch,
  expandTabs,
  type Hunk,
  type Line,
  type Patch,
  type Side,
} from './patch.ts'

/** Parameters for inserting a working-copy `<review>` comment via `core/comment.ts`. */
export interface WriteCommentInput {
  file: string
  afterLine: number
  lineText: string
  text: string
  lineCount: number
  quote?: string
}

/** Line range targeted by a comment (`line` through `end_line` on one side of a file). */
export interface Target {
  /** Index into Patch.files (needed because `git log -p` can list the same path twice). */
  file: number
  side: Side
  line: number
  end_line?: number
  /** Start offset in `line` and exclusive end offset in `end_line` for text selections, in UTF-16
   * code units of the raw (unexpanded) file lines, as the payload's `columns` has them. */
  columns?: [number, number]
}

/** Returns line `l` of hunk `h` from the raw patch text without tab expansion. */
export function rawLine(patch: Patch, h: number, l: Line): string {
  const hunk = patch.hunks[h]!
  const i = hunk.lines.indexOf(l)
  return (patch.text.slice(...hunk.content).split('\n')[i] ?? '')
    .replace(/\r$/, '')
    .slice(hunk.columns)
}

/** Maps a display offset `at` (tabs expanded) back to `raw`. Offsets inside an expanded tab snap to
 * the tab's start, or to its end when `after` is true. */
export function rawOffset(raw: string, at: number, tabSize: number, after = false): number {
  let i = 0
  while (i < raw.length && expandTabs(raw.slice(0, i + 1), tabSize).length <= at) i++
  return after && i < raw.length && expandTabs(raw.slice(0, i), tabSize).length < at
    ? i + 1
    : i
}

/** Maps a raw line offset `at` to its offset after tab expansion. */
export const shownOffset = (raw: string, at: number, tabSize: number) =>
  expandTabs(raw.slice(0, at), tabSize).length

/** Adapts a file in `patch` into a LineSource (raw, unexpanded lines and hunk change runs) for
 * shared/lineContext.ts. */
function lineSource(patch: Patch, file: number): LineSource {
  const source: LineSource = {
    additionLines: [],
    deletionLines: [],
    isPartial: true,
    hunks: [],
  }
  for (const h of patch.files[file]!.hunks) {
    const hunk = patch.hunks[h]!
    const raw = patch.text.slice(...hunk.content).split('\n')
    const add = { start: 0, count: 0, index: source.additionLines.length }
    const del = { start: 0, count: 0, index: source.deletionLines.length }
    const changes: Change[] = []
    let change: Change | undefined
    hunk.lines.forEach((l, i) => {
      const text = (raw[i] ?? '').replace(/\r$/, '').slice(hunk.columns)
      // A run of removed and added lines is one change.
      if (l.kind === 'ctx') change = undefined
      else if ((l.kind === 'add' || l.kind === 'del') && !change)
        changes.push(
          (change = {
            type: 'change',
            additions: 0,
            deletions: 0,
            additionLineIndex: source.additionLines.length,
            deletionLineIndex: source.deletionLines.length,
          }),
        )
      if (change && l.kind === 'add') change.additions++
      if (change && l.kind === 'del') change.deletions++
      // Check line numbers because combined diffs only number the new side. Removed lines in a
      // combined diff still go into deletionLines with start 0 (unnumbered) so lineChanges can
      // include them.
      if (l.new) {
        add.start ||= l.new
        add.count++
        source.additionLines.push(text)
      }
      if (l.old || l.kind === 'del') {
        del.start ||= l.old
        del.count++
        source.deletionLines.push(text)
      }
    })
    source.hunks.push({
      additionStart: add.start,
      additionCount: add.count,
      additionLineIndex: add.index,
      deletionStart: del.start,
      deletionCount: del.count,
      deletionLineIndex: del.index,
      hunkContent: changes,
    })
  }
  return source
}

/** Builds the SendInput payload for a comment of `text` on `target`. */
export function sendInput(patch: Patch, target: Target, text: string): SendInput {
  const f = patch.files[target.file]!
  const side = target.side === 'new' ? 'additions' : 'deletions'
  const [first, last] = [target.line, target.end_line ?? target.line]
  const blob = target.side === 'new' ? f.newBlob : f.oldBlob
  const source = lineSource(patch, target.file)
  return {
    file: f.path,
    side,
    lines: [first, last],
    columns: target.columns ?? null,
    code: lineContext(source, side, first, last),
    changes: lineChanges(source, side, first, last),
    blob: blob && !/^0+$/.test(blob) ? blob : null,
    text,
  }
}

/** Builds the parameters to insert a working-copy `<review>` comment for `target`. */
export function writeCommentInput(
  patch: Patch,
  target: Target,
  text: string,
): WriteCommentInput {
  const f = patch.files[target.file]!
  const first = target.line
  const afterLine = target.end_line ?? target.line
  const rawByLine = new Map<number, string>()
  for (const h of f.hunks) {
    const hunk = patch.hunks[h]!
    const raw = patch.text.slice(...hunk.content).split('\n')
    hunk.lines.forEach((l, i) => {
      if (l.new >= first && l.new <= afterLine) {
        rawByLine.set(l.new, (raw[i] ?? '').replace(/\r$/, '').slice(hunk.columns))
      }
    })
  }
  const lineText = rawByLine.get(afterLine)
  if (lineText === undefined) {
    throw new Error(`Line ${afterLine} is not in the diff`)
  }
  let quote: string | undefined
  if (target.columns) {
    const [startCol, endCol] = target.columns
    const parts: string[] = []
    for (let n = first; n <= afterLine; n++) {
      const line = rawByLine.get(n) ?? ''
      if (n === first && n === afterLine) parts.push(line.slice(startCol, endCol))
      else if (n === first) parts.push(line.slice(startCol))
      else if (n === afterLine) parts.push(line.slice(0, endCol))
      else parts.push(line)
    }
    quote = parts.join('\n')
  }
  return {
    file: f.path,
    afterLine,
    lineText,
    text,
    lineCount: afterLine - first + 1,
    quote,
  }
}

export async function parseDisplayPatch(
  text: string,
  tabSize?: number,
  cwd?: string,
  workingCopy = false,
): Promise<Patch> {
  const patch = parsePatch(text, tabSize)
  if (!patch.text.includes('<review')) return patch
  const { getCommentSyntax, readFirstLine, reviewSyntaxes } =
    await import('../core/commentSyntax.ts')
  await Promise.all(
    patch.files.map(async (file) => {
      if (!patch.text.slice(...file.range).includes('<review')) return
      const firstHunk = patch.hunks[file.hunks[0]!]
      const firstLine = firstHunk?.lines.find((line) => line.new === 1)
      let syntax = getCommentSyntax(file.path, firstLine?.text ?? '')
      if (!syntax && !firstLine && cwd && !file.deleted) {
        const { blob, repoRoot } = await import('./wholeFile.ts')
        const data = await blob(file.newBlob, cwd)
        const line =
          data?.toString('utf8', 0, 256).split('\n', 1)[0] ??
          (workingCopy ? await readFirstLine(repoRoot(cwd), file.path).catch(() => '') : '')
        syntax = getCommentSyntax(file.path, line)
      }
      file.reviewSyntaxes = reviewSyntaxes(syntax)
    }),
  )
  return patch
}

const OPEN_MATCHERS: [CommentSyntax, RegExp, RegExp][] = [
  ...REVIEW_COMMENT_SYNTAXES,
  BARE_COMMENT,
].map((s) => [s, reviewTagRegex(s, REVIEW_OPEN_TAG), reviewTagRegex(s, REVIEW_CLOSE_TAG)])

export type ReviewLine =
  | { kind: 'open'; title: string }
  | { kind: 'body'; text: string }
  | { kind: 'close' }

interface ReviewBlock {
  openLine: number
  lineNumbers: number[]
  lines: string[]
  syntax: CommentSyntax
}

const blockCache = new WeakMap<Hunk, ReviewBlock[]>()
const reviewCache = new WeakMap<Hunk, Map<number, ReviewLine>>()

function matchOpen(
  line: string,
  candidates: CommentSyntax[],
): { syntax: CommentSyntax; closeRe: RegExp } | undefined {
  for (const [syntax, openRe, closeRe] of OPEN_MATCHERS) {
    if (candidates.includes(syntax) && openRe.test(line) && isReviewBodyLine(line, syntax))
      return { syntax, closeRe }
  }
  return undefined
}

function stripComment(line: string, syntax: CommentSyntax): string {
  let s = line.trim()
  if (syntax.prefix && s.startsWith(syntax.prefix)) s = s.slice(syntax.prefix.length)
  if (syntax.suffix && s.endsWith(syntax.suffix)) s = s.slice(0, -syntax.suffix.length)
  return s.trim()
}

function reviewTitle(openLine: string): string {
  const attrs = reviewOpenTagAttributes(openLine)
  const parts = ['Comment']
  if (attrs['covers']) parts.push(attrs['covers'])
  if (attrs['on']) parts.push(`"${attrs['on'].replaceAll('&quot;', '"')}"`)
  return parts.join(' · ')
}

/** Parses and caches validated `<review>…</review>` blocks in `hunkIndex`. Both rendering and
 * resolution use this list so executable code between stray tags is never styled or deleted. */
function reviewBlocks(patch: Patch, hunkIndex: number): ReviewBlock[] {
  const hunk = patch.hunks[hunkIndex]
  if (!hunk) return []
  let blocks = blockCache.get(hunk)
  if (blocks) return blocks
  blocks = []
  const candidates = patch.files[hunk.file]!.reviewSyntaxes
  if (!candidates) return blocks
  const raw = patch.text.slice(...hunk.content).split('\n')
  let pending:
    | { syntax: CommentSyntax; closeRe: RegExp; entries: { line: number; text: string }[] }
    | undefined
  const tryOpen = (line: number, text: string) => {
    const matched = matchOpen(text, candidates)
    if (matched) pending = { ...matched, entries: [{ line, text }] }
  }
  hunk.lines.forEach((l, i) => {
    if (l.kind === 'del' || l.kind === 'note' || l.new <= 0) return
    const text = (raw[i] ?? '').replace(/\r$/, '').slice(hunk.columns)
    if (!pending) {
      tryOpen(l.new, text)
      return
    }
    if (pending.closeRe.test(text) && isReviewBodyLine(text, pending.syntax)) {
      pending.entries.push({ line: l.new, text })
      blocks!.push({
        openLine: pending.entries[0]!.line,
        lineNumbers: pending.entries.map((e) => e.line),
        lines: pending.entries.map((e) => e.text),
        syntax: pending.syntax,
      })
      pending = undefined
    } else if (isReviewBodyLine(text, pending.syntax)) {
      pending.entries.push({ line: l.new, text })
    } else {
      pending = undefined
      tryOpen(l.new, text)
    }
  })
  blockCache.set(hunk, blocks)
  return blocks
}

/** Maps new-side line numbers in `hunkIndex` that belong to a validated `<review>…</review>`
 * block to their box role (`open`, `body`, or `close`). */
export function reviewLines(patch: Patch, hunkIndex: number): Map<number, ReviewLine> {
  const hunk = patch.hunks[hunkIndex]
  if (!hunk) return new Map()
  let map = reviewCache.get(hunk)
  if (map) return map
  map = new Map()
  for (const block of reviewBlocks(patch, hunkIndex)) {
    map.set(block.lineNumbers[0]!, { kind: 'open', title: reviewTitle(block.lines[0]!) })
    for (let k = 1; k < block.lineNumbers.length - 1; k++) {
      map.set(block.lineNumbers[k]!, {
        kind: 'body',
        text: stripComment(block.lines[k]!, block.syntax),
      })
    }
    map.set(block.lineNumbers.at(-1)!, { kind: 'close' })
  }
  reviewCache.set(hunk, map)
  return map
}

/** If `newLine` in `hunkIndex` is on or inside a validated `<review>…</review>` block, returns its
 * 1-based opening line number and displayed raw lines; otherwise undefined. */
export function reviewBlockAt(
  patch: Patch,
  hunkIndex: number,
  newLine: number,
): { line: number; lines: string[] } | undefined {
  for (const block of reviewBlocks(patch, hunkIndex)) {
    if (block.lineNumbers.includes(newLine)) {
      return { line: block.openLine, lines: block.lines }
    }
  }
  return undefined
}
