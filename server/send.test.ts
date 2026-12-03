/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SendInput } from '../shared/types.ts'
import type { DiffArgs, ErrorResponse } from '../shared/types.ts'
import { TOKEN_HEADER } from '../shared/types.ts'
import { isolateVcsConfig } from '../testUtil.ts'
import { buildPayload } from '../core/send.ts'
import type { SendPayload } from '../core/send.ts'
import type * as DiffModule from '../core/diff.ts'

// getDiff is mocked so the routes don't need a repo.
const getDiff = vi.hoisted(() => vi.fn())
vi.mock('../core/diff.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof DiffModule>()),
  getDiff,
}))

// See main.test.ts: HOME must be isolated before main.ts loads.
const home = await isolateVcsConfig()
const { startServer } = await import('./main.ts')
const { buildApp } = await import('./app.ts')
const dir = await mkdtemp(join(tmpdir(), 'skepsis-send-'))

afterAll(async () => {
  await rm(home, { recursive: true, force: true })
  await rm(dir, { recursive: true, force: true })
})

const jj: DiffArgs = {
  vcs: 'jj',
  args: ['-r', '@-'],
  toWorkingCopy: false,
  files: [],
  endpoints: null,
}

const comment: SendInput = {
  file: 'src/a.ts',
  side: 'additions',
  lines: [42, 45],
  columns: null,
  code: [{ lines: [41, 46], text: 'const a = 1\nconst b = 2' }],
  changes: null,
  blob: 'abc123',
  text: 'why two?',
}

const post = (
  url: string,
  token: string,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  fetch(`${url}/api/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [TOKEN_HEADER]: token, ...headers },
    body: JSON.stringify(body),
  })

describe('/api/send', () => {
  beforeEach(() => {
    getDiff.mockReset()
    getDiff.mockResolvedValue({
      patch: 'diff --git a/src/a.ts b/src/a.ts\nindex a1d0001..fe0002 100644\n',
      fileHashes: { 'src/a.ts': 'fe0002' },
    })
  })

  async function serve(send: string | null) {
    const { port, token, close } = await startServer({ diffSource: jj, cwd: dir, send })
    return { url: `http://localhost:${port}`, token, close }
  }

  it("doesn't exist without --send", async () => {
    const { url, token, close } = await serve(null)
    expect((await post(url, token, comment)).status).toBe(404)
    const diff = (await (
      await fetch(`${url}/api/diff`, { headers: { [TOKEN_HEADER]: token } })
    ).json()) as { send: boolean }
    expect(diff.send).toBe(false)
    close()
  })

  it("sends the page's blob, even once the file has changed", async () => {
    // The server's diff has moved on to fe0002, but the lines and excerpt
    // come from the version the page shows.
    const out = join(dir, 'route.json')
    const { url, token, close } = await serve(`cat > ${out}`)
    const res = await post(url, token, comment)
    expect(res.status).toBe(200)
    const sent = JSON.parse(await readFile(out, 'utf8')) as SendPayload
    expect(sent.blob).toBe('abc123')
    expect(sent.text).toBe('why two?')
    expect((await post(url, token, { ...comment, blob: 'not a blob' })).status).toBe(400)
    close()
  })

  it('reports a failed command as an error', async () => {
    const { url, token, close } = await serve('echo "no agent" >&2; exit 1')
    const res = await post(url, token, comment)
    expect(res.status).toBe(502)
    expect(((await res.json()) as ErrorResponse).error).toBe('no agent')
    close()
  })

  it('turns away other origins and hosts', async () => {
    const { url, token, close } = await serve('true')
    const { port } = new URL(url)
    expect(
      (await post(url, token, comment, { Origin: 'http://localhost:9999' })).status,
    ).toBe(403)
    // undici won't let a request set Host, so check that one through the gate
    // test; same-origin requests from the page pass.
    expect(
      (await post(url, token, comment, { Origin: `http://localhost:${port}` })).status,
    ).toBe(200)
    close()
  })

  it('runs sends one at a time, in order', async () => {
    const log = join(dir, 'order.log')
    // The first send is the slow one, so without the queue it would finish last.
    const { url, token, close } = await serve(
      `t=$(grep -o '"text":"[a-z]*"' | cut -d '"' -f 4); [ "$t" = one ] && sleep 0.3; echo "$t" >> ${log}`,
    )
    const first = post(url, token, { ...comment, text: 'one' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const second = post(url, token, { ...comment, text: 'two' })
    await Promise.all([first, second])
    expect(await readFile(log, 'utf8')).toBe('one\ntwo\n')
    close()
  })
})

it('/api/send, guard off, calls send for a request the guard would turn away', async () => {
  getDiff.mockResolvedValue({ patch: '', fileHashes: {} })
  const got: SendPayload[] = []
  const app = await buildApp({
    diffSource: jj,
    cwd: dir,
    guard: false,
    send: async (p) => {
      got.push(p)
      return { ok: true, output: '' }
    },
  })
  // No token, and a Host and Origin that aren't loopback
  const res = await app.fetch(
    new Request('https://example.ts.net/api/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://example.ts.net' },
      body: JSON.stringify(comment),
    }),
  )
  expect(res.status).toBe(200)
  expect(got).toEqual([buildPayload(jj, dir, comment)])
})
