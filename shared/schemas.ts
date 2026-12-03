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
import { THEME_MODES, type SendInput } from './types.ts'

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

/** A comment for the --send command, as the page posts it (SendInput). Only
 *  `text` is required by the contract; the page always anchors it to lines. */
export const sendRequestSchema = z.object({
  file: z.string().nullable(),
  side: z.enum(['additions', 'deletions']).nullable(),
  lines: z.tuple([z.number().int().positive(), z.number().int().positive()]).nullable(),
  columns: z
    .tuple([z.number().int().nonnegative(), z.number().int().nonnegative()])
    .nullable(),
  code: z
    .array(
      z.object({
        lines: z.tuple([z.number().int().positive(), z.number().int().positive()]),
        text: z.string(),
      }),
    )
    .min(1)
    .nullable(),
  // Optional so older clients that omit `changes` still validate.
  changes: z
    .array(
      z.object({
        deletions: z
          .tuple([z.number().int().positive(), z.number().int().positive()])
          .nullable(),
        additions: z
          .tuple([z.number().int().positive(), z.number().int().positive()])
          .nullable(),
        diff: z.string(),
      }),
    )
    .min(1)
    .nullable()
    .default(null),
  blob: z
    .string()
    .regex(/^[0-9a-f]+$/)
    .nullable(),
  text: z.string().min(1),
}) satisfies z.ZodType<SendInput>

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
