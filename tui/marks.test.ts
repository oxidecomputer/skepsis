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
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { extractFileHashes } from '../core/diff.ts'
import type { DiffArgs, DiffResponse } from '../shared/types.ts'
import { isolateVcsConfig, run } from '../testUtil.ts'
import { hunkKey, parsePatch } from './patch.ts'

// viewed.ts reads HOME at module load, so isolate it before importing.
const home = await isolateVcsConfig()
const { buildApp } = await import('../server/app.ts')
const { fixture, open } = await import('./harness.ts')
const { PatchMarks } = await import('./marks.ts')

let tmp: string
let n = 0
/** Creates a fresh directory per test so viewed marks stay isolated. */
const dir = async () => {
  const d = join(tmp, `dir-${n++}`)
  await mkdir(d)
  return d
}

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'skepsis-tui-marks-'))
})

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true })
  await rm(home, { recursive: true, force: true })
})

const keyOf = (text: string) => {
  const p = parsePatch(text)
  return p.hunks.map((h) => hunkKey(p, h))
}

describe('keys', () => {
  // Reference keys jjr wrote to its log for marks.patch, marking each of its hunks in turn with v,
  // and the files it marked as it did (identical hunks, a tab, a deleted file, a non-ASCII path,
  // and a missing trailing newline).
  const patch = parsePatch(fixture('marks.patch'))

  it("are jjr's for hunks", () => {
    expect(patch.hunks.map((h) => hunkKey(patch, h))).toEqual([
      '0242b9ebe97ff5c6',
      '100cf634ac653577',
      '92f3579929b81ad0',
      'a85877ea38d534fa',
      '59d52d64684fde5a',
    ])
  })

  it("are the page's, and jjr's, for files", () => {
    expect(extractFileHashes(patch.text)).toEqual({
      'f.txt': '2222222',
      'gone.rs': '0000000',
      'x/ü.md': '4444444',
    })
  })

  // The tests of jjr/src/viewed.rs
  const at = (start: number, path: string, line: string) =>
    keyOf(
      `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n` +
        `@@ -${start},1 +${start},1 @@\n-old\n+${line}\n`,
    )[0]

  it("are of a hunk's path and lines, not its line numbers", () => {
    expect(at(1, 'f', 'new')).toBe(at(9, 'f', 'new'))
    expect(at(1, 'f', 'new')).not.toBe(at(1, 'g', 'new'))
    expect(at(1, 'f', 'new')).not.toBe(at(1, 'f', 'newer'))
    expect(at(1, 'f', 'new')).toHaveLength(16)
  })

  it('tell hunks alike apart', () => {
    const keys = keyOf(
      'diff --git a/f b/f\n--- a/f\n+++ b/f\n' +
        '@@ -1,1 +1,1 @@\n-old\n+new\n' +
        '@@ -9,1 +9,1 @@\n-old\n+new\n' +
        '@@ -20,1 +20,1 @@\n-other\n+new\n',
    )
    expect(new Set(keys).size).toBe(3)
  })
})

/** Builds a minimal single-file git patch for `path`, with an index line of `blobs` and the hunks
 * in `body`. */
const file = (path: string, body: string, blobs: string) =>
  `diff --git a/${path} b/${path}\nindex ${blobs} 100644\n--- a/${path}\n+++ b/${path}\n${body}`

describe('a path git quotes', () => {
  it('is unquoted, and the file can be marked viewed', async () => {
    const quoted = [
      'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"\n',
      'index 1111111..2222222 100644\n--- "a/caf\\303\\251.txt"\n+++ "b/caf\\303\\251.txt"\n',
      '@@ -1,2 +1,2 @@\n-a\n+A\n b\n',
    ].join('')
    const r = await open(quoted, { marks: await dir(), height: 20 })
    expect(r.app.patch.files[0]!.path).toBe('café.txt')
    await r.type('v')
    expect(r.app.view.message).toBe('')
    expect(r.app.view.marks!.files[0]).toBe(true)
  })

  it('is unquoted as the name a file is renamed to', () => {
    const p = parsePatch(
      [
        'diff --git a/old.txt "b/caf\\303\\251.txt"\n',
        'similarity index 100%\nrename from old.txt\nrename to "caf\\303\\251.txt"\n',
      ].join(''),
    )
    expect([p.files[0]!.oldPath, p.files[0]!.path]).toStrictEqual(['old.txt', 'café.txt'])
  })

  it('with " b/" in it is the whole name', () => {
    const patch =
      'diff --git a/x b/y.txt b/x b/y.txt\nindex 1111111..2222222 100644\n@@ -1 +1 @@\n-a\n+b\n'
    expect(parsePatch(patch).files[0]!.path).toBe('x b/y.txt')
    expect(Object.keys(extractFileHashes(patch))).toStrictEqual(['x b/y.txt'])
  })
})

describe('v and V', () => {
  const basic = fixture('basic.patch')

  it('mark only the entry under the cursor of a file a git log -p has twice', async () => {
    // Two commits' entries for app.ts, each with its own blob.
    const log = [
      ['2', '1111111..2222222', 'b', 'c'],
      ['1', '0000001..1111111', 'a', 'b'],
    ]
      .map(
        ([commit, index, from, to]) =>
          `commit ${commit}\n\ndiff --git a/app.ts b/app.ts\nindex ${index} 100644\n` +
          `--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-${from}\n+${to}\n`,
      )
      .join('')
    const cwd = await dir()
    const r = await open(log, { marks: cwd, height: 20 })
    await r.type('v')
    expect(r.app.view.marks!.files).toStrictEqual([true, false])
    const again = await open(log, { marks: cwd, height: 20 })
    expect(again.app.view.marks!.files).toStrictEqual([true, false])
  })

  it('fold what they mark, check its header, and go on to the next one not viewed', async () => {
    const cwd = await dir()
    const r = await open(basic, { marks: cwd, height: 20 })
    expect(r.app.view.status().join('')).toContain('0/4 hunks viewed')
    await r.type('jV')
    expect(r.screen()).toMatchSnapshot()
    await r.type('v')
    expect(r.screen()).toMatchSnapshot()
    expect(r.app.view.status().join('')).toContain('2/4 hunks viewed')
  })

  it('keep their marks for the next run, which opens with what is viewed folded', async () => {
    const cwd = await dir()
    const first = await open(basic, { marks: cwd, height: 20 })
    await first.type('v')
    const second = await open(basic, { marks: cwd, height: 20 })
    expect(second.screen()).toMatchSnapshot()
    // Pressing v on a viewed file unmarks the file and all its hunks and opens it.
    await second.type('v')
    expect(second.app.view.status().join('')).toContain('0/4 hunks viewed')
  })

  it('unmark one hunk of a viewed file, which opens only that hunk', async () => {
    const cwd = await dir()
    const r = await open(basic, { marks: cwd, height: 20 })
    await r.type('v')
    await r.type('gg<tab>j') // back to the file, open it, and onto its first hunk, still viewed
    await r.type('V')
    expect(r.app.view.status().join('')).toContain('1/4 hunks viewed')
    expect(r.screen()).toMatchSnapshot()
  })

  it('say why on a row with no hunk', async () => {
    const r = await open(basic, { marks: await dir() })
    await r.type('V')
    expect(r.app.view.message).toBe('V marks the hunk the cursor is in: use v for the file')
  })

  it("leave the marks of a diff r shows while they're written", async () => {
    const cwd = await dir()
    const a = file('a.txt', '@@ -1,2 +1,2 @@\n-a\n+A\n b\n', '1111111..2222222')
    const b = file('b.txt', '@@ -1,2 +1,2 @@\n-c\n+C\n d\n', '3333333..4444444')
    const r = await open(a + b, { marks: cwd, height: 20 })
    // The same files in the other order.
    const next = parsePatch(b + a, 4)
    const nextMarks = await PatchMarks.load(next, cwd)
    // Start a mark write on a.txt, then deliver a refreshed diff before it completes.
    r.app.key('v')
    await new Promise((done) => setImmediate(done))
    r.app.update(next, nextMarks)
    await r.app.busy
    expect(r.app.view.marks).toBe(nextMarks)
  })

  it('look for a hunk once a V queued behind another mark runs', async () => {
    const r = await open(basic, { marks: await dir(), height: 20 })
    // On a hunk header, press V twice (queuing the second) and move to the file header with p.
    r.app.view.key('j')
    r.app.key('V')
    r.app.key('V')
    r.app.key('p')
    await r.app.busy
    expect(r.app.view.message).toBe('V marks the hunk the cursor is in: use v for the file')
  })
})

it('share file marks with the page', async () => {
  const cwd = join(await dir(), 'repo')
  await run('git', ['init', '-q', cwd], tmp)
  await writeFile(join(cwd, 'f.txt'), 'f1\n')
  await writeFile(join(cwd, 'g.txt'), 'g1\n')
  await run('git', ['add', '.'], cwd)
  await run('git', ['commit', '-qm', 'init'], cwd)
  await writeFile(join(cwd, 'f.txt'), 'f2\n')
  await writeFile(join(cwd, 'g.txt'), 'g2\n')
  const diffSource: DiffArgs = {
    vcs: 'git',
    args: ['HEAD'],
    toWorkingCopy: true,
    files: [],
    endpoints: { left: 'HEAD', right: 'workingCopy' },
  }
  const app = await buildApp({ cwd, diffSource, guard: false })
  const api = async (method: string, path: string, body?: object) =>
    app.fetch(
      new Request(`http://localhost${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body && JSON.stringify(body),
      }),
    )
  const diff = async () => (await (await api('GET', '/api/diff')).json()) as DiffResponse

  // Marked in the page, viewed in the TUI.
  const { patch, fileHashes } = await diff()
  await api('POST', '/api/viewed', { file: 'f.txt', hash: fileHashes['f.txt'] })
  const tui = await open(patch, { marks: cwd })
  expect(tui.app.view.marks!.files).toEqual([true, false])

  // Marked and unmarked in the TUI, viewed and not in the page.
  await tui.type('jv') // g.txt, the next file not viewed
  expect((await diff()).viewed).toEqual(fileHashes)
  await tui.type('ggv')
  expect((await diff()).viewed).toEqual({ 'g.txt': fileHashes['g.txt'] })
})
