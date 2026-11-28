/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type * as MarksModule from './marks.ts'
import type * as ViewedModule from './viewed.ts'

// viewed.ts reads HOME when it loads, so stub it first and import after.
let home: string
let Marks: typeof MarksModule.Marks
let viewed: typeof ViewedModule
let n = 0
/** Returns a fresh directory per test so each test has isolated marks. */
const cwd = () => join(home, `repo-${n++}`)
const hunksOf = (dir: string) => viewed.viewedPath(dir).replace(/\.viewed$/, '.hunks')
const today = () => Math.floor(Date.now() / 86_400_000)

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'skepsis-marks-'))
  vi.stubEnv('HOME', home)
  ;({ Marks } = await import('./marks.ts'))
  viewed = await import('./viewed.ts')
})

afterAll(async () => {
  vi.unstubAllEnvs()
  await rm(home, { recursive: true, force: true })
})

const file = (hunks: string[], hash = 'b10b'): MarksModule.MarkedFile => ({
  key: { path: 'f.txt', hash },
  hunks,
})

// The tests of jjr/src/hunk_marks.rs
describe('the hunk log', () => {
  it('keeps marks to read again', async () => {
    const dir = cwd()
    const f = { hunks: ['a', 'b'] }
    const marks = await Marks.load(dir)
    expect(marks.hunkViewed(f, 0)).toBe(false)
    await marks.toggleHunk(f, 0)
    await marks.toggleHunk(f, 1)
    await marks.toggleHunk(f, 1)
    const again = await Marks.load(dir)
    expect([again.hunkViewed(f, 0), again.hunkViewed(f, 1)]).toEqual([true, false])
    expect(await readFile(hunksOf(dir), 'utf8')).toBe(
      `+a ${today()}\n+b ${today()}\n-b ${today()}\n`,
    )
  })

  it("keeps two writers' marks, each appending", async () => {
    const dir = cwd()
    const [one, two] = await Promise.all([Marks.load(dir), Marks.load(dir)])
    await one.toggleHunk({ hunks: ['a'] }, 0)
    await two.toggleHunk({ hunks: ['b'] }, 0)
    const again = await Marks.load(dir)
    expect(again.fileViewed({ hunks: ['a', 'b'] })).toBe(true)
  })

  it('drops marks older than 30 days, lines that are not marks, and a log that is not text', async () => {
    const dir = cwd()
    await mkdir(join(home, '.local', 'share', 'skepsis'), { recursive: true })
    const f = { hunks: ['recent', 'old'] }
    await writeFile(
      hunksOf(dir),
      `+recent ${today() - 30}\n+old ${today() - 31}\nnot a line\n+x y\n`,
    )
    const marks = await Marks.load(dir)
    expect([marks.hunkViewed(f, 0), marks.hunkViewed(f, 1)]).toEqual([true, false])
    await writeFile(hunksOf(dir), Buffer.from([0xff, 0xfe]))
    expect((await Marks.load(dir)).hunkViewed(f, 0)).toBe(false)
  })

  it('writes a long log again with only its marks', async () => {
    const dir = cwd()
    const marks = await Marks.load(dir)
    await marks.toggleHunk({ hunks: ['kept'] }, 0)
    for (let i = 0; i < 60; i++) {
      // oxlint-disable-next-line no-await-in-loop -- each mark after the last
      await marks.toggleHunk({ hunks: ['a'] }, 0)
      // oxlint-disable-next-line no-await-in-loop
      await marks.toggleHunk({ hunks: ['a'] }, 0)
    }
    expect((await readFile(hunksOf(dir), 'utf8')).split('\n')).toHaveLength(122)
    const again = await Marks.load(dir)
    expect(again.fileViewed({ hunks: ['kept'] })).toBe(true)
    expect(again.hunkViewed({ hunks: ['a'] }, 0)).toBe(false)
    expect(await readFile(hunksOf(dir), 'utf8')).toBe(`+kept ${today()}\n`)
  })
})

// The rules of jjr/src/viewed.rs
describe('hunk and file marks together', () => {
  it('views a file whose hunks are all marked, and marks it for the page', async () => {
    const dir = cwd()
    const f = file(['a', 'b'])
    const marks = await Marks.load(dir)
    expect(await marks.toggleHunk(f, 0)).toBe(true)
    expect(marks.fileViewed(f)).toBe(false)
    await marks.toggleHunk(f, 1)
    expect(marks.fileViewed(f)).toBe(true)
    expect(await viewed.loadViewed(dir, { 'f.txt': 'b10b' })).toEqual({ 'f.txt': 'b10b' })
  })

  it('views every hunk of a file the page marked, and unmarking one opens only it', async () => {
    const dir = cwd()
    await viewed.markViewed(dir, 'f.txt', 'b10b')
    const f = file(['a', 'b', 'c'])
    const marks = await Marks.load(dir)
    expect([0, 1, 2].map((h) => marks.hunkViewed(f, h))).toEqual([true, true, true])
    expect(await marks.toggleHunk(f, 1)).toBe(false)
    expect([0, 1, 2].map((h) => marks.hunkViewed(f, h))).toEqual([true, false, true])
    expect(marks.fileViewed(f)).toBe(false)
    expect(await viewed.loadViewed(dir, { 'f.txt': 'b10b' })).toEqual({})
  })

  it('unmarks a file and all its hunks, so that the whole file opens', async () => {
    const dir = cwd()
    const f = file(['a', 'b'])
    const marks = await Marks.load(dir)
    await marks.toggleHunk(f, 0)
    expect(await marks.toggleFile(f)).toBe(true)
    expect(marks.hunkViewed(f, 1)).toBe(true)
    expect(await marks.toggleFile(f)).toBe(false)
    expect([marks.hunkViewed(f, 0), marks.hunkViewed(f, 1)]).toEqual([false, false])
    const again = await Marks.load(dir)
    expect(again.hunkViewed(f, 0)).toBe(false)
  })

  it('does not view a file of a new version, nor one with no hunks for its hunk marks', async () => {
    const dir = cwd()
    await viewed.markViewed(dir, 'f.txt', 'old')
    const marks = await Marks.load(dir)
    expect(marks.fileViewed(file(['a'], 'new'))).toBe(false)
    expect(marks.fileViewed(file([], 'new'))).toBe(false)
  })

  it('keeps apart the marks of a file a diff has twice, each with its own hash', async () => {
    const dir = cwd()
    const [one, two] = [file(['a'], 'b10b1'), file(['b'], 'b10b2')]
    const marks = await Marks.load(dir)
    expect(await marks.toggleFile(one)).toBe(true)
    expect([marks.fileViewed(one), marks.fileViewed(two)]).toEqual([true, false])
    await marks.toggleFile(two)
    const again = await Marks.load(dir)
    expect([again.fileViewed(one), again.fileViewed(two)]).toEqual([true, true])
    await again.toggleFile(one)
    expect([again.fileViewed(one), again.fileViewed(two)]).toEqual([false, true])
  })

  it('refuses a file with no key, and marks its hunks', async () => {
    const marks = await Marks.load(cwd())
    const f = { hunks: ['a'] }
    await expect(marks.toggleFile(f)).rejects.toThrow('no key to mark it by')
    await marks.toggleHunk(f, 0)
    expect(marks.fileViewed(f)).toBe(true)
    expect(await marks.toggleFile(f)).toBe(false)
    expect(marks.hunkViewed(f, 0)).toBe(false)
  })
})
