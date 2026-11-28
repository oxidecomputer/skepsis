/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import type { FileDiffMetadata } from '@pierre/diffs'
import type { SendRequest } from './schemas.ts'

const stripNewline = (line: string | undefined) => (line ?? '').replace(/\r?\n$/, '')

/** The parts of a parsed file diff that lineContext reads, so that a caller
 *  with its own parse of the patch needn't build a whole FileDiffMetadata */
export type LineSource = Pick<
  FileDiffMetadata,
  'additionLines' | 'deletionLines' | 'isPartial'
> & {
  hunks: Pick<
    FileDiffMetadata['hunks'][number],
    | 'additionStart'
    | 'additionCount'
    | 'additionLineIndex'
    | 'deletionStart'
    | 'deletionCount'
    | 'deletionLineIndex'
  >[]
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
): SendRequest['code'] {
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
