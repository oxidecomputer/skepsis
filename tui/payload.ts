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
import type { Patch, Side } from './patch.ts'

/** Line range targeted by a comment (`line` through `end_line` on one side of a file). */
export interface Target {
  /** Index into Patch.files (needed because `git log -p` can list the same path twice). */
  file: number
  side: Side
  line: number
  end_line?: number
}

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
    columns: null,
    code: lineContext(source, side, first, last),
    changes: lineChanges(source, side, first, last),
    blob: blob && !/^0+$/.test(blob) ? blob : null,
    text,
  }
}
