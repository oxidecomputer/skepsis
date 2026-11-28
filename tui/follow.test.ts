/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import * as Diff from '../core/diff.ts'
import type { DiffArgs } from '../shared/types.ts'
import { isolateVcsConfig, run as exec } from '../testUtil.ts'

// Delegates to the mock getDiff override when a test installs one.
const diffs = vi.hoisted(() => ({
  getDiff: undefined as undefined | (() => Promise<{ patch: string; fileHashes: object }>),
}))
vi.mock('../core/diff.ts', async (importOriginal) => {
  const real = await importOriginal<typeof Diff>()
  return {
    ...real,
    getDiff: (...args: Parameters<typeof real.getDiff>) =>
      diffs.getDiff ? diffs.getDiff() : real.getDiff(...args),
  }
})
const { getDiff } = Diff

// viewed.ts reads HOME at module load, so isolate it before importing.
const home = await isolateVcsConfig()
const { open } = await import('./harness.ts')
const { Follow } = await import('./follow.ts')

let tmp: string
let n = 0

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'skepsis-tui-follow-'))
})

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true })
  await rm(home, { recursive: true, force: true })
})

const source: DiffArgs = {
  vcs: 'git',
  args: ['HEAD'],
  toWorkingCopy: true,
  files: [],
  endpoints: { left: 'HEAD', right: 'workingCopy' },
}

const lines = (from: number, to: number, change: Record<number, string> = {}) =>
  Array.from(
    { length: to - from + 1 },
    (_, i) => change[from + i] ?? `line ${from + i}`,
  ).join('\n') + '\n'

/** Creates a git repo with f.txt and g.txt committed and then changed by `f` and `g`, and opens its
 * diff in the TUI with a Follow instance. */
async function repo(f: Record<number, string>, g: Record<number, string>, send = false) {
  const cwd = join(tmp, `repo-${n++}`)
  await exec('git', ['init', '-q', cwd], tmp)
  await writeFile(join(cwd, 'f.txt'), lines(1, 30))
  await writeFile(join(cwd, 'g.txt'), lines(1, 5))
  await exec('git', ['add', '.'], cwd)
  await exec('git', ['commit', '-qm', 'init'], cwd)
  const change = async (file: string, edits: Record<number, string>) =>
    writeFile(join(cwd, file), lines(1, file === 'f.txt' ? 30 : 5, edits))
  await change('f.txt', f)
  await change('g.txt', g)
  const { patch } = await getDiff(source, cwd)
  const run = await open(patch, { marks: cwd, height: 24, send })
  return { run, change, follow: new Follow(run.app, source, cwd, 4, patch) }
}

it('a change on disk shows a notice that stays, and r shows the new diff in place', async () => {
  const { run, change, follow } = await repo(
    { 3: 'three', 25: 'twenty-five' },
    { 2: 'two' },
  )
  run.refresh = async () => ((await follow.refresh()) ? undefined : 'unchanged')
  // Current cursor line summary and its screen row.
  const at = () => [
    run.app.view.status().join('').split('  ·  ')[1],
    run.app.view.screen.lineOf(run.app.view.screen.cursor),
  ]

  await follow.check()
  expect(run.redraws).toBe(0)

  await change('g.txt', { 2: 'two', 4: 'four' })
  await follow.check()
  expect(run.redraws).toBe(1)
  expect(run.app.notice).toEqual(['The diff changed on disk · 1 file · r refresh', 'g.txt'])
  expect(run.app.view.patch.text).not.toContain('+four')
  // Identical polls and navigation keys neither redraw nor clear the notice.
  await follow.check()
  expect(run.redraws).toBe(1)
  await run.type('k')
  expect(run.app.notice).toBeDefined()
  expect(run.screen()).toMatchSnapshot()
  // With the cursor at the bottom, the notice moves to the top, above the cursor's row.
  await run.type('G')
  const shown = run.screen().split('\n')
  const notice = shown.findIndex((l) => l.includes('changed on disk'))
  const cursor = shown.findIndex((l) => l.startsWith('▌'))
  expect(notice).toBeGreaterThanOrEqual(0)
  expect(notice).toBeLessThan(cursor - 3)
  await run.type('ggjjjjj')
  const before = at()
  await run.type('r')
  expect(run.app.view.patch.text).toContain('+four')
  expect(at()).toEqual(before)
  expect(run.app.notice).toBeUndefined()
})

it('a change on disk that goes back takes its notice with it', async () => {
  const { run, change, follow } = await repo({ 3: 'three' }, {})
  await change('g.txt', { 1: 'one' })
  await follow.check()
  expect(run.app.notice).toEqual([
    'The diff changed on disk · 1 file · r refresh',
    'g.txt  new in diff',
  ])
  await change('g.txt', {})
  await follow.check()
  expect(run.app.notice).toBeUndefined()
})

it('brings back unviewed the hunks that changed, and keeps the others viewed', async () => {
  const { run, change, follow } = await repo({ 3: 'three', 25: 'twenty-five' }, {})
  await run.type('jVV') // the two hunks of f.txt, which marks the file too
  expect(run.app.view.marks!.files[0]).toBe(true)

  await change('f.txt', { 3: 'three', 25: '25' })
  await follow.refresh()
  const marks = run.app.view.marks!
  expect([marks.files[0], marks.hunks[0], marks.hunks[1]]).toEqual([false, true, false])
  expect(run.app.view.screen.foldedFiles[0]).toBe(false)
  expect(run.app.view.screen.foldedHunks.slice(0, 2)).toEqual([true, false])
})

it('with a comment box open, r is text, and r after the box closes shows the change', async () => {
  const { run, change, follow } = await repo({ 3: 'three' }, {}, true)
  run.refresh = async () => ((await follow.refresh()) ? undefined : 'unchanged')
  await run.type('jjjcabout this')
  await change('f.txt', { 3: 'three', 4: 'four' })
  await follow.check()
  expect(run.app.notice?.[0]).toMatch(/changed on disk/)
  await run.type(' r')
  expect(run.app.view.editor!.area.value).toBe('about this r')
  expect(run.app.view.patch.text).not.toContain('+four')
  await run.type('<esc>r')
  expect(run.app.view.patch.text).toContain('+four')
  expect(run.app.notice).toBeUndefined()
})

const tick = () => new Promise((done) => setImmediate(done))

it('a poll that joins one r waits behind still runs before r, and the polls after it after', async () => {
  const patch =
    'diff --git a/a.txt b/a.txt\nindex 1111111..2222222 100644\n@@ -1 +1 @@\n-a\n+A\n'
  const { run } = await repo({}, {})
  // Each run of the diff waits until the test lets it return.
  let [running, most] = [0, 0]
  const waiting: (() => void)[] = []
  diffs.getDiff = () => {
    most = Math.max(most, ++running)
    return new Promise((done) =>
      waiting.push(() => {
        running--
        done({ patch, fileHashes: {} })
      }),
    )
  }
  try {
    const follow = new Follow(run.app, source, tmp, 4, patch)
    void follow.check()
    const r = follow.refresh() // waits for the poll
    void follow.check() // joins the first poll
    await tick()
    waiting.shift()!() // the poll returns, and r's run starts
    await tick()
    void follow.check() // a poll while r's run runs
    await tick()
    waiting.shift()!()
    await tick()
    waiting.shift()?.()
    await tick()
    await r
    expect(most).toBe(1)
  } finally {
    diffs.getDiff = undefined
  }
})

it('ignores jj pager formatting differences (renames, escaped ANSI, show header) when polling', async () => {
  // Stdin from `jj show` / `jj diff --color=always`: commit header before `diff --git`,
  // rename without `similarity index`, and ESC in file content rendered as U+241B (`␛`).
  const piped = [
    'Commit ID: abcdef\nAuthor: A <a@example.com>\n\n    msg\n\n',
    'diff --git a/old.ts b/new.ts\n',
    'rename from old.ts\n',
    'rename to new.ts\n',
    'index 1111111..2222222 100644\n',
    '--- a/old.ts\n',
    '+++ b/new.ts\n',
    '@@ -1 +1 @@\n',
    '-const a = 1\n',
    '+const a = 2\n',
    'diff --git a/ansi.diff b/ansi.diff\n',
    'new file mode 100644\n',
    'index 0000000..3333333\n',
    '--- /dev/null\n',
    '+++ b/ansi.diff\n',
    '@@ -0,0 +1 @@\n',
    '+␛[1mdiff --git a/x b/x␛[m\n',
  ].join('')
  // getDiff (`jj --color=never` + normalizeJjRenames): no commit header, `similarity index`
  // inserted, and raw `\x1b` bytes in file content.
  const polled = [
    'diff --git a/old.ts b/new.ts\n',
    'similarity index 50%\n',
    'rename from old.ts\n',
    'rename to new.ts\n',
    'index 1111111..2222222 100644\n',
    '--- a/old.ts\n',
    '+++ b/new.ts\n',
    '@@ -1 +1 @@\n',
    '-const a = 1\n',
    '+const a = 2\n',
    'diff --git a/ansi.diff b/ansi.diff\n',
    'new file mode 100644\n',
    'index 0000000..3333333\n',
    '--- /dev/null\n',
    '+++ b/ansi.diff\n',
    '@@ -0,0 +1 @@\n',
    '+\x1b[1mdiff --git a/x b/x\x1b[m\n',
  ].join('')
  const run = await open(piped, { height: 24 })
  let current = polled
  diffs.getDiff = async () => ({ patch: current, fileHashes: {} })
  const jjSource: DiffArgs = { ...source, vcs: 'jj' }
  try {
    const follow = new Follow(run.app, jjSource, tmp, 4, piped)
    await follow.check()
    expect(run.app.notice).toBeUndefined()
    expect(await follow.refresh()).toBe(false)

    // When a real change lands, only the changed file is listed.
    current =
      polled +
      'diff --git a/README.md b/README.md\n' +
      'index 4444444..5555555 100644\n' +
      '--- a/README.md\n' +
      '+++ b/README.md\n' +
      '@@ -1 +1 @@\n' +
      '-hi\n' +
      '+hello\n'
    await follow.check()
    expect(run.app.notice).toEqual([
      'The diff changed on disk · 1 file · r refresh',
      'README.md  new in diff',
    ])
  } finally {
    diffs.getDiff = undefined
  }
})
