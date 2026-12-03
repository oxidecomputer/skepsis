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
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type * as ViewedModule from './viewed.ts'

// viewed.ts reads HOME when it loads, so stub it first and import after.
let home: string
let viewed: typeof ViewedModule
let n = 0
const cwd = () => join(home, `repo-${n++}`)

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'skepsis-viewed-'))
  vi.stubEnv('HOME', home)
  viewed = await import('./viewed.ts')
})

afterAll(async () => {
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

describe('viewed store', () => {
  it('persists viewed marks for paths with tabs, newlines, or leading quotes', async () => {
    const dir = cwd()
    const files = {
      'has\ttab.txt': 'h1',
      'has\nnewline.txt': 'h2',
      'has\rcr.txt': 'h3',
      '"quoted".txt': 'h4',
      'plain.txt': 'h5',
    }
    for (const [path, hash] of Object.entries(files)) {
      // oxlint-disable-next-line no-await-in-loop -- markViewed reads and rewrites the file
      await viewed.markViewed(dir, path, hash)
    }
    expect(await viewed.loadViewed(dir, files)).toEqual(files)
    // Unmarking one does not disturb the others.
    await viewed.unmarkViewed(dir, 'has\ttab.txt', 'h1')
    const { 'has\ttab.txt': _, ...rest } = files
    expect(await viewed.loadViewed(dir, files)).toEqual(rest)
  })

  it('reads existing unescaped viewed records alongside encoded ones', async () => {
    const dir = cwd()
    const path = viewed.viewedPath(dir)
    const now = Date.now()
    await mkdir(join(home, '.local', 'share', 'skepsis'), { recursive: true })
    await writeFile(
      path,
      `plain.txt\th1\t${now}\n"legacy\th2\t${now}\n"quoted"\th3\t${now}\n`,
    )
    expect(
      await viewed.loadViewed(dir, {
        'plain.txt': 'h1',
        '"legacy': 'h2',
        '"quoted"': 'h3',
      }),
    ).toEqual({
      'plain.txt': 'h1',
      '"legacy': 'h2',
      '"quoted"': 'h3',
    })
  })
})
