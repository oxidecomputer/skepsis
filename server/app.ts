/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { serveStatic } from '@hono/node-server/serve-static'
import { zValidator } from '@hono/zod-validator'
import { readFile } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import type { DiffArgs } from '../shared/types.ts'
import { diffPaths, getDiff, patchHash } from '../core/diff.ts'
import { commentsAllowed } from '../core/diffSource.ts'
import { displayCommand } from '../core/displayCommand.ts'
import { getFileContents } from '../core/fileContents.ts'
import { getGeneratedFiles } from '../core/generated.ts'
import { loadViewed, markViewed, unmarkViewed, unmarkViewedAll } from '../core/viewed.ts'
import { insertComment, removeComment } from '../core/comment.ts'
import { getCommentSyntaxes } from '../core/commentSyntax.ts'
import { loadTheme, saveTheme, themeBootScript } from '../core/settings.ts'
import { newToken, sendGate, tokenMatches } from './gate.ts'
import { buildPayload, oneAtATime } from '../core/send.ts'
import type { SendPayload, SendResult } from '../core/send.ts'
import {
  viewedRequestSchema,
  viewedDeleteSchema,
  viewedDeleteAllSchema,
  commentRequestSchema,
  commentDeleteSchema,
  sendRequestSchema,
  fileContentsQuerySchema,
  themeRequestSchema,
} from '../shared/schemas.ts'
import { DEFAULT_TAB_SIZE, TOKEN_HEADER } from '../shared/types.ts'
import type {
  DiffHashResponse,
  DiffResponse,
  FileContentsResponse,
  OkResponse,
  ErrorResponse,
  ThemeResponse,
  WalkthroughResponse,
} from '../shared/types.ts'

export interface BuildOptions {
  diffSource: DiffArgs
  /** Absolute. Where jj/git run, and what comment and file paths are relative to */
  cwd: string
  /** Serve /api/diff-hash for the page's change polling. Default true. */
  poll?: boolean
  /** Delivers a comment the page sends. Unset, /api/send doesn't exist and
   *  the page has no Send button. */
  send?: ((payload: SendPayload) => Promise<SendResult>) | null
  /** Default true: API requests need the per-run token, and /api/send needs
   *  a loopback Host and a matching Origin. False when a host application
   *  checks requests before they get here */
  guard?: boolean
  /** Tab width in columns (default: DEFAULT_TAB_SIZE) */
  tabSize?: number
  /** Absolute path of a walkthrough file (see shared/walkthrough.ts) for the
   *  page to show beside the diff. It's read on each request, so it can be
   *  written after the server starts and rewritten while the page is open. */
  walkthrough?: string | null
}

/** A fetch handler for the page and its API, rooted at `/` */
export interface App {
  fetch(request: Request): Response | Promise<Response>
  /** The value API requests must send in the token header, or null when
   *  `guard` is false */
  token: string | null
}

/** The page and its API for one diff. Runs the diff once and rejects if it
 *  fails. */
export async function buildApp(opts: BuildOptions): Promise<App> {
  const { diffSource, cwd, poll = true, send, guard = true } = opts
  const { tabSize = DEFAULT_TAB_SIZE, walkthrough = null } = opts
  // How the page and errors name the walkthrough: relative to the repo, or
  // absolute when it's outside it (a scratch file, say)
  const walkthroughName =
    walkthrough &&
    (relative(cwd, walkthrough).startsWith('..') ? walkthrough : relative(cwd, walkthrough))
  // The paths in the latest diff. A request's path is joined onto the repo
  // directory, so the routes that read or write files only take one of these:
  // `../` could otherwise reach anything the process can.
  let diffFiles = new Set<string>()
  const runDiff = async () => {
    const diff = await getDiff(diffSource, cwd)
    diffFiles = diffPaths(diff)
    return diff
  }
  /** Throws unless `file` is in the diff, running it again first if the last
   *  one didn't have it */
  const requireInDiff = async (file: string) => {
    if (diffFiles.has(file)) return
    await runDiff()
    if (!diffFiles.has(file))
      throw new HTTPException(400, { message: `Not a file in this diff: ${file}` })
  }

  // Fail fast on bad args by running the exact diff command we'll serve.
  // /api/diff re-runs it per request to stay fresh.
  await runDiff()

  const app = new Hono()
  const token = guard ? newToken() : null

  // Every API call must carry the token (see tokenMatches). The theme boot
  // script is the exception: a <script src> can't send a header, and all it
  // gives away is the theme.
  app.use('/api/*', async (c, next) => {
    if (
      token === null ||
      c.req.path === '/api/theme.js' ||
      tokenMatches(c.req.header(TOKEN_HEADER), token)
    )
      return next()
    return c.json(
      {
        error:
          'This page has no valid token. Open the URL skepsis printed when it started.',
      } satisfies ErrorResponse,
      401,
    )
  })

  const commentsEnabled = commentsAllowed(diffSource)

  app.get('/api/diff', async (c) => {
    const { patch, fileHashes } = await runDiff()
    const files = Object.keys(fileHashes)
    const [viewed, generated, commentSyntaxes] = await Promise.all([
      loadViewed(cwd, fileHashes),
      getGeneratedFiles(cwd, files),
      commentsEnabled ? getCommentSyntaxes(cwd, files) : {},
    ])
    return c.json({
      patch,
      revset: displayCommand(diffSource),
      repo: basename(cwd),
      vcs: diffSource.vcs,
      interdiff: !!diffSource.interdiff,
      commentsEnabled,
      expandable: diffSource.endpoints !== null,
      fileHashes,
      patchHash: patchHash(patch),
      poll,
      send: !!send,
      tabSize,
      viewed,
      commentSyntaxes,
      generated,
      walkthrough: walkthroughName,
    } satisfies DiffResponse)
  })

  app.get('/api/walkthrough', async (c) => {
    if (!walkthrough)
      return c.json(
        { error: 'no walkthrough (--walkthrough)' } satisfies ErrorResponse,
        404,
      )
    const source = await readFile(walkthrough, 'utf8').catch(
      (err: NodeJS.ErrnoException) => {
        throw new HTTPException(404, {
          message:
            err.code === 'ENOENT'
              ? `${walkthroughName} doesn't exist yet`
              : `Can't read ${walkthroughName}: ${err.message}`,
        })
      },
    )
    return c.json({ source } satisfies WalkthroughResponse)
  })

  // Polled every few seconds while the page is visible. Requests that arrive
  // while a diff is running share its result rather than starting another, so
  // several tabs, or a diff slower than the interval, never pile up. /api/diff
  // doesn't share: it follows the page's own edits (a comment), and a poll
  // that started before the edit would hand back the old patch. For the same
  // reason, an edit stops later polls from sharing a diff already running.
  let hashInFlight: Promise<string> | null = null
  app.get('/api/diff-hash', async (c) => {
    if (!poll)
      return c.json({ error: 'polling is off (--no-poll)' } satisfies ErrorResponse, 404)
    if (!hashInFlight) {
      const run = runDiff()
        .then(({ patch }) => patchHash(patch))
        .finally(() => {
          if (hashInFlight === run) hashInFlight = null
        })
      hashInFlight = run
    }
    return c.json({ hash: await hashInFlight } satisfies DiffHashResponse)
  })

  app.get('/api/file-contents', zValidator('query', fileContentsQuerySchema), async (c) => {
    const { path, oldPath } = c.req.valid('query')
    await requireInDiff(path)
    if (oldPath) await requireInDiff(oldPath)
    const contents = await getFileContents(diffSource, cwd, path, oldPath)
    return c.json(contents satisfies FileContentsResponse)
  })

  app.post('/api/viewed', zValidator('json', viewedRequestSchema), async (c) => {
    const { file, hash } = c.req.valid('json')
    await markViewed(cwd, file, hash)
    return c.json({ ok: true } satisfies OkResponse)
  })

  app.delete('/api/viewed', zValidator('json', viewedDeleteSchema), async (c) => {
    const { file, hash } = c.req.valid('json')
    await unmarkViewed(cwd, file, hash)
    return c.json({ ok: true } satisfies OkResponse)
  })

  app.delete('/api/viewed-all', zValidator('json', viewedDeleteAllSchema), async (c) => {
    const { files } = c.req.valid('json')
    await unmarkViewedAll(cwd, files)
    return c.json({ ok: true } satisfies OkResponse)
  })

  app.post('/api/comment', zValidator('json', commentRequestSchema), async (c) => {
    if (!commentsEnabled)
      throw new HTTPException(403, {
        message: 'Comments are only available when reviewing the working copy',
      })
    const { file, afterLine, lineText, text, lineCount, quote } = c.req.valid('json')
    await requireInDiff(file)
    await insertComment(cwd, file, afterLine, lineText, text, lineCount, quote)
    hashInFlight = null
    return c.json({ ok: true } satisfies OkResponse)
  })

  // Calls `send`, which for the CLI runs a command, so only the page may call
  // it (see gate.ts).
  if (send) {
    const sendInOrder = oneAtATime(send)
    app.post(
      '/api/send',
      async (c, next) => {
        const headers = {
          host: c.req.header('host'),
          origin: c.req.header('origin'),
        }
        if (guard && !sendGate(headers))
          return c.json({ error: 'forbidden' } satisfies ErrorResponse, 403)
        await next()
      },
      zValidator('json', sendRequestSchema),
      async (c) => {
        // The blob comes from the page with the lines and excerpt, so all
        // three describe the version on screen even if the file has changed
        // since. Nothing here awaits before sendInOrder, so sends queue up in
        // the order they arrive.
        const r = await sendInOrder(buildPayload(diffSource, cwd, c.req.valid('json')))
        if (!r.ok) return c.json({ error: r.error } satisfies ErrorResponse, 502)
        return c.json({ ok: true } satisfies OkResponse)
      },
    )
  }

  app.delete('/api/comment', zValidator('json', commentDeleteSchema), async (c) => {
    if (!commentsEnabled)
      throw new HTTPException(403, {
        message: 'Comments are only available when reviewing the working copy',
      })
    const { file, line } = c.req.valid('json')
    await requireInDiff(file)
    await removeComment(cwd, file, line)
    hashInFlight = null
    return c.json({ ok: true } satisfies OkResponse)
  })

  app.get('/api/theme', async (c) => {
    return c.json({ theme: await loadTheme() } satisfies ThemeResponse)
  })

  // Loaded by a render-blocking <script> in index.html (see themeBootScript).
  // no-store: a cached copy would re-apply an old preference before React
  // corrects it, flashing the wrong theme — the exact problem this solves.
  app.get('/api/theme.js', async (c) => {
    c.header('Cache-Control', 'no-store')
    c.header('Content-Type', 'text/javascript')
    return c.body(themeBootScript(await loadTheme()))
  })

  app.post('/api/theme', zValidator('json', themeRequestSchema), async (c) => {
    await saveTheme(c.req.valid('json').theme)
    return c.json({ ok: true } satisfies OkResponse)
  })

  // import.meta.dirname is `server/` from source and `dist/` in `dist/lib.js`
  // or the server chunk imported by `dist/cli.js`. Both sit one level below the
  // package root, so this path works for both.
  const distDir = join(import.meta.dirname, '..', 'dist', 'web')

  // No fallback to index.html for other paths: the page's URLs are relative,
  // so it would load nothing from below the root.
  app.use('*', serveStatic({ root: distDir }))

  app.onError((err, c) => {
    const status = err instanceof HTTPException ? err.status : 500
    return c.json({ error: err.message } satisfies ErrorResponse, status)
  })

  return { fetch: app.fetch, token }
}
