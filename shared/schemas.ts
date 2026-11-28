/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// The API's request schemas, kept out of types.ts so that importing a type or
// constant from there doesn't load zod.

import { z } from 'zod'
import { THEME_MODES } from './types.ts'

export const viewedRequestSchema = z.object({
  file: z.string(),
  hash: z.string(),
})

export const viewedDeleteSchema = z.object({
  file: z.string(),
  hash: z.string(),
})

export const viewedDeleteAllSchema = z.object({
  files: z.array(viewedDeleteSchema),
})

export const commentRequestSchema = z.object({
  file: z.string(),
  afterLine: z.number(),
  /** What the page shows at afterLine, so a file that changed since the diff
   *  loaded can't take the comment on the wrong line. */
  lineText: z.string(),
  text: z.string(),
  /** How many lines the comment covers, ending at afterLine. */
  lineCount: z.number().int().min(1).optional(),
  /** The selected text, for a comment on part of those lines. */
  quote: z.string().optional(),
})

/** A comment for the --send command. Only `text` is required by the
 *  contract; the page always anchors it to lines. */
export const sendRequestSchema = z.object({
  file: z.string().nullable(),
  side: z.enum(['additions', 'deletions']).nullable(),
  lines: z.tuple([z.number().int().positive(), z.number().int().positive()]).nullable(),
  /** For a comment on selected text rather than whole lines: where the text
   *  starts in the first line and ends (exclusive) in the last, 0-based, in
   *  UTF-16 code units. */
  columns: z
    .tuple([z.number().int().nonnegative(), z.number().int().nonnegative()])
    .nullable(),
  /** An excerpt around the lines commented on, as runs of consecutive lines
   *  with each run's first and last line. Lines the diff hides split it. */
  code: z
    .array(
      z.object({
        lines: z.tuple([z.number().int().positive(), z.number().int().positive()]),
        text: z.string(),
      }),
    )
    .min(1)
    .nullable(),
  /** The blob ID of `side`'s version of the file as the page shows it, the
   *  version `lines` and `code` come from */
  blob: z
    .string()
    .regex(/^[0-9a-f]+$/)
    .nullable(),
  text: z.string().min(1),
})

export const commentDeleteSchema = z.object({
  file: z.string(),
  line: z.number(),
})

export const fileContentsQuerySchema = z.object({
  path: z.string(),
  // Present for renamed files: the path to fetch the old-side content from.
  oldPath: z.string().optional(),
})

export const themeRequestSchema = z.object({ theme: z.enum(THEME_MODES) })

// --- Request types (inferred from schemas) ---

export type ViewedRequest = z.infer<typeof viewedRequestSchema>
export type CommentRequest = z.infer<typeof commentRequestSchema>
export type CommentDeleteRequest = z.infer<typeof commentDeleteSchema>
export type SendRequest = z.infer<typeof sendRequestSchema>
