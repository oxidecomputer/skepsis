/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { TOKEN_HEADER } from './shared/types.ts'
import type { DiffResponse, ErrorResponse, FileContentsResponse } from './shared/types.ts'
import type { App, AppOptions, SendPayload } from './lib.ts'
import { isolateVcsConfig, run } from './testUtil.ts'

// See server/main.test.ts: HOME must be isolated before the server loads.
const home = await isolateVcsConfig()
const { createApp } = await import('./lib.ts')

let tmp: string
/** A git repo with sub/f.txt changed from "before" to "after" in the working tree */
let repo: string

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'skepsis-lib-test-'))
  repo = join(tmp, 'repo')
  await run('git', ['init', '-q', repo], tmp)
  await mkdir(join(repo, 'sub'))
  await writeFile(join(repo, 'sub', 'f.txt'), 'before\n')
  await run('git', ['add', '.'], repo)
  await run('git', ['commit', '-qm', 'init'], repo)
  await writeFile(join(repo, 'sub', 'f.txt'), 'after\n')
})

afterAll(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true })
  await rm(home, { recursive: true, force: true })
})

const get = (app: App, path: string, headers: Record<string, string> = {}) =>
  app.fetch(new Request(`https://example.ts.net${path}`, { headers }))

it('serves the diff the revision options select, behind the token', async () => {
  const app = await createApp({ cwd: repo, revisions: 'HEAD' })
  expect((await get(app, '/api/diff')).status).toBe(401)

  const headers = { [TOKEN_HEADER]: app.token! }
  const diff = (await (await get(app, '/api/diff', headers)).json()) as DiffResponse
  expect(diff.source).toBe('git')
  expect(diff.revset).toBe('git diff HEAD')
  expect(diff.patch).toContain('-before\n+after')
  expect(diff.send).toBe(false)
  const contents = await get(app, '/api/file-contents?path=sub/f.txt', headers)
  expect((await contents.json()) as FileContentsResponse).toEqual({
    oldContents: 'before\n',
    newContents: 'after\n',
  })
})

it('rejects a cwd below the repository root', async () => {
  await expect(createApp({ cwd: join(repo, 'sub'), revisions: 'HEAD' })).rejects.toThrow(
    /cwd must be the root of the git repository/,
  )
})

it('rejects what the CLI refuses', async () => {
  await expect(createApp({ cwd: repo, interdiff: true, from: 'HEAD' })).rejects.toThrow(
    '--interdiff needs jj',
  )
  await expect(createApp({ cwd: tmp })).rejects.toThrow('Not in a jj or git repository')
})

it('calls send with the payload, and reports a throw as the error', async () => {
  const got: SendPayload[] = []
  const app = await createApp({
    cwd: repo,
    revisions: 'HEAD',
    guard: false,
    send: (payload) => {
      if (payload.text === 'fail') throw new Error('no agent')
      got.push(payload)
    },
  })
  expect(app.token).toBeNull()
  const send = (text: string) =>
    app.fetch(
      new Request('https://example.ts.net/api/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          file: null,
          side: null,
          lines: null,
          columns: null,
          code: null,
          blob: null,
          text,
        }),
      }),
    )
  expect((await send('hello')).status).toBe(200)
  expect(got).toMatchObject([{ root: repo, text: 'hello', prompt: expect.any(String) }])
  const failed = await send('fail')
  expect(failed.status).toBe(502)
  expect(((await failed.json()) as ErrorResponse).error).toBe('no agent')
})

/** diff -u output changing f.txt's line to `line`, with no blob IDs */
const plainPatch = (line: string) =>
  `--- f.txt\n+++ f.txt\n@@ -1 +1 @@\n-before\n+${line}\n`

it('serves a patch string outside a repository, with viewed state and polling off', async () => {
  const opts = { cwd: tmp, patch: plainPatch('after'), guard: false }
  const app = await createApp({ ...opts, label: 'f.diff' })
  const diff = (await (await get(app, '/api/diff')).json()) as DiffResponse
  expect(diff).toMatchObject({
    revset: 'f.diff',
    cwd: tmp,
    source: 'patch',
    commentsEnabled: false,
    poll: false,
    viewed: {},
  })
  const hash = diff.fileHashes['f.txt']!
  const viewed = await app.fetch(
    new Request('https://example.ts.net/api/viewed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: 'f.txt', hash }),
    }),
  )
  expect(viewed.status).toBe(200)
  // Viewed state is kept for the directory, so another app there sees it too
  const other = await createApp(opts)
  const again = (await (await get(other, '/api/diff')).json()) as DiffResponse
  expect(again).toMatchObject({ revset: 'patch', viewed: { 'f.txt': hash } })
})

it('calls a patch function on each check, with the cwd it is given as root', async () => {
  let line = 'first'
  const got: SendPayload[] = []
  const app = await createApp({
    cwd: tmp,
    patch: async () => plainPatch(line),
    guard: false,
    send: (payload) => void got.push(payload),
  })
  const hash = async () =>
    ((await (await get(app, '/api/diff-hash')).json()) as { hash: string }).hash
  const first = await hash()
  line = 'second'
  expect(await hash()).not.toBe(first)
  const sent = await app.fetch(
    new Request('https://example.ts.net/api/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        file: 'f.txt',
        side: 'additions',
        lines: [1, 1],
        columns: null,
        code: null,
        blob: null,
        text: 'why?',
      }),
    }),
  )
  expect(sent.status).toBe(200)
  expect(got).toMatchObject([
    { root: tmp, diff: { command: 'patch', toWorkingCopy: false } },
  ])
})

it('rejects what the types refuse, for callers without them, and a patch that is not a diff', async () => {
  const untyped = (opts: object) => createApp(opts as AppOptions)
  await expect(
    untyped({ cwd: tmp, patch: plainPatch('after'), revisions: 'HEAD', files: ['f.txt'] }),
  ).rejects.toThrow("patch can't be combined with revisions, files")
  await expect(untyped({ cwd: repo, label: 'x' })).rejects.toThrow(
    'label is only for a patch',
  )
  await expect(createApp({ cwd: 'rel', patch: plainPatch('after') })).rejects.toThrow(
    'cwd must be an absolute path',
  )
  await expect(createApp({ cwd: repo, patch: 'not a diff' })).rejects.toThrow(
    'Not a unified diff',
  )
})
