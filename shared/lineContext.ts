/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import type { ChangeContent, FileDiffMetadata } from '@pierre/diffs'
import type { CodeRun, LineChange } from './types.ts'

const stripNewline = (line: string | undefined) => (line ?? '').replace(/\r?\n$/, '')

/** A run of removed and added lines in a hunk */
export type Change = Pick<
  ChangeContent,
  'type' | 'additions' | 'deletions' | 'additionLineIndex' | 'deletionLineIndex'
>

/** Subset of FileDiffMetadata that lineContext and lineChanges read, so callers
 *  with their own patch parser do not need to build a full FileDiffMetadata. */
export type LineSource = Pick<
  FileDiffMetadata,
  'additionLines' | 'deletionLines' | 'isPartial'
> & {
  hunks: (Pick<
    FileDiffMetadata['hunks'][number],
    | 'additionStart'
    | 'additionCount'
    | 'additionLineIndex'
    | 'deletionStart'
    | 'deletionCount'
    | 'deletionLineIndex'
  > & {
    /** Hunk changes and context entries (lineChanges skips context). */
    hunkContent: ({ type: 'context' } | Change)[]
  })[]
}

/** The lines a sent comment covers, with a little context, and the excerpt's
 *  first and last line: for the far end to find the spot by once line numbers
 *  drift, and to tell the lines commented on from the context. A partial diff
 *  can hide lines in the middle, so the excerpt comes in runs of consecutive
 *  lines. */
export function lineContext(
  fileDiff: LineSource,
  side: 'additions' | 'deletions',
  first: number,
  last: number,
  context = 2,
): CodeRun[] | null {
  const lines = side === 'additions' ? fileDiff.additionLines : fileDiff.deletionLines
  const out: [number, string][] = []
  // A whole-file diff holds every line in order, expanded ones included.
  if (!fileDiff.isPartial) {
    const start = Math.max(1, first - context)
    const end = Math.min(lines.length, last + context)
    for (let n = start; n <= end; n++) out.push([n, stripNewline(lines[n - 1])])
  } else {
    for (const h of fileDiff.hunks) {
      const start = side === 'additions' ? h.additionStart : h.deletionStart
      const count = side === 'additions' ? h.additionCount : h.deletionCount
      const index = side === 'additions' ? h.additionLineIndex : h.deletionLineIndex
      for (let i = 0; i < count; i++) {
        const n = start + i
        if (n >= first - context && n <= last + context)
          out.push([n, stripNewline(lines[index + i])])
      }
    }
  }
  if (!out.length) return null
  const runs: [number, string][][] = []
  for (const entry of out) {
    const run = runs.at(-1)
    if (run && run.at(-1)![0] === entry[0] - 1) run.push(entry)
    else runs.push([entry])
  }
  return runs.map((run) => ({
    lines: [run[0]![0], run.at(-1)![0]],
    text: run.map(([, l]) => l).join('\n'),
  }))
}

/** Returns a side's [first, last] line numbers, or null when empty or unnumbered (line 0). */
const range = (s: { at: number; count: number }): [number, number] | null =>
  s.count && s.at ? [s.at, s.at + s.count - 1] : null

/** Maximum lines per side included in a change's diff excerpt. */
const CHANGE_LINES = 12

/** Returns every change overlapping `first`..`last` on `side`, with old/new
 *  line ranges and a unified diff excerpt. When a side exceeds CHANGE_LINES,
 *  keeps CHANGE_LINES of each side starting two lines before `first` and marks
 *  omissions with `…`. Returns null if the range covers only context lines. */
export function lineChanges(
  fileDiff: LineSource,
  side: 'additions' | 'deletions',
  first: number,
  last: number,
): LineChange[] | null {
  const out: LineChange[] = []
  for (const h of fileDiff.hunks)
    for (const c of h.hunkContent) {
      if (c.type !== 'change') continue
      // First line number, line count, and array offset for each side.
      const sides = {
        deletions: {
          // 0 when the old side starts at line 0, such as unnumbered removals in a merge's combined
          // diff.
          at:
            h.deletionStart && h.deletionStart + c.deletionLineIndex - h.deletionLineIndex,
          count: c.deletions,
          index: c.deletionLineIndex,
          lines: fileDiff.deletionLines,
          mark: '-',
        },
        additions: {
          at: h.additionStart + c.additionLineIndex - h.additionLineIndex,
          count: c.additions,
          index: c.additionLineIndex,
          lines: fileDiff.additionLines,
          mark: '+',
        },
      }
      const own = sides[side]
      if (first > own.at + own.count - 1 || last < own.at || !own.count) continue
      const from = Math.max(0, first - own.at - 2)
      const excerpt = (s: typeof own) => {
        const start = Math.min(from, Math.max(0, s.count - CHANGE_LINES))
        const end = Math.min(s.count, start + CHANGE_LINES)
        const rows = s.lines
          .slice(s.index + start, s.index + end)
          .map((l) => s.mark + stripNewline(l))
        return [...(start > 0 ? ['…'] : []), ...rows, ...(end < s.count ? ['…'] : [])]
      }
      out.push({
        deletions: range(sides.deletions),
        additions: range(sides.additions),
        diff: [...excerpt(sides.deletions), ...excerpt(sides.additions)].join('\n'),
      })
    }
  return out.length ? out : null
}
