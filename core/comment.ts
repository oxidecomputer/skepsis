/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { withContainedFile } from './containedFile.ts'
import { commentSyntaxAt, getCommentSyntax, reviewSyntaxes } from './commentSyntax.ts'
import {
  isReviewBodyLine,
  REVIEW_CLOSE_TAG,
  REVIEW_OPEN_TAG,
  reviewOpenTag,
  reviewTagRegex,
} from '../shared/reviewComments.ts'

async function editCommentFile(cwd: string, file: string, edit: (lines: string[]) => void) {
  await withContainedFile(cwd, file, 'edit', async (fh) => {
    const lines = (await fh.readFile('utf8')).split('\n')
    edit(lines)
    const data = Buffer.from(lines.join('\n'))
    let offset = 0
    while (offset < data.length) {
      // oxlint-disable-next-line no-await-in-loop -- each write continues at the previous offset
      const { bytesWritten } = await fh.write(data, offset, data.length - offset, offset)
      offset += bytesWritten
    }
    await fh.truncate(data.length)
  })
}

export async function insertComment(
  cwd: string,
  file: string,
  afterLine: number,
  lineText: string,
  text: string,
  lineCount = 1,
  quote?: string,
): Promise<void> {
  await editCommentFile(cwd, file, (lines) => {
    if (afterLine < 1 || afterLine > lines.length) {
      throw new Error(`Line ${afterLine} out of range (file has ${lines.length} lines)`)
    }

    const targetLine = lines[afterLine - 1]!
    if (targetLine.replace(/\r$/, '') !== lineText.replace(/\r?\n$/, '')) {
      throw new Error(`Line ${afterLine} changed on disk. Refresh and try again.`)
    }

    // Match indentation of the target line
    const indent = targetLine.match(/^(\s*)/)?.[1] ?? ''
    const { prefix, suffix } = commentSyntaxAt(file, lines, afterLine)
    // Text containing the comment's close delimiter would end the comment
    // early, so break the delimiter up with a space. `{/* */}` ends at `*/`.
    const close = suffix?.replace(/}$/, '')
    const escape = (body: string) =>
      close ? body.replaceAll(close, `${close.slice(0, -1)} ${close.slice(-1)}`) : body
    // prefix may be empty (bare fallback for unknown file types), so join only
    // the non-empty parts
    const wrap = (body: string) =>
      indent + [prefix, escape(body), suffix].filter(Boolean).join(' ')

    const commentLines = [
      // The covered lines end at afterLine, so they can't start before line 1
      wrap(reviewOpenTag(Math.min(lineCount, afterLine), quote)),
      ...text.split('\n').map((line) => wrap(line)),
      wrap(REVIEW_CLOSE_TAG),
    ]

    lines.splice(afterLine, 0, ...commentLines)
  })
}

export async function removeComment(
  cwd: string,
  file: string,
  line: number,
  expectedLines?: string[],
): Promise<void> {
  await editCommentFile(cwd, file, (lines) => {
    if (line < 1 || line > lines.length) {
      throw new Error(`Line ${line} out of range`)
    }

    // Take the marker from the open tag rather than recomputing the section:
    // a sectioned file's comment may predate an edit that moved it, or an
    // older version that always used `//`.
    const syntax = reviewSyntaxes(getCommentSyntax(file, lines[0] ?? '')).find(
      (s) =>
        isReviewBodyLine(lines[line - 1]!, s) &&
        reviewTagRegex(s, REVIEW_OPEN_TAG).test(lines[line - 1]!),
    )
    if (!syntax) throw new Error(`Line ${line} is not a <review> open tag`)
    const closeRe = reviewTagRegex(syntax, REVIEW_CLOSE_TAG)

    let end = line
    while (end < lines.length) {
      if (!isReviewBodyLine(lines[end]!, syntax)) {
        throw new Error(`Line ${end + 1} is not part of the <review> comment`)
      }
      if (closeRe.test(lines[end]!)) break
      end++
    }
    if (end >= lines.length) {
      throw new Error(`No </review> close tag found after line ${line}`)
    }

    const block = lines.slice(line - 1, end + 1)
    if (
      expectedLines &&
      (block.length !== expectedLines.length ||
        block.some((l, i) => l.replace(/\r$/, '') !== expectedLines[i]!.replace(/\r$/, '')))
    ) {
      throw new Error(`Comment at line ${line} changed on disk. Refresh and try again.`)
    }

    lines.splice(line - 1, end - line + 2)
  })
}
