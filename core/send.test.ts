/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { SendInput } from '../shared/types.ts'
import type { DiffArgs } from '../shared/types.ts'
import { buildPayload, callSend, oneAtATime, renderPrompt, runSend } from './send.ts'
import type { SendPayload, SendResult } from './send.ts'

const dir = await mkdtemp(join(tmpdir(), 'skepsis-send-'))

afterAll(async () => {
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

const payload = (input: Partial<SendInput> = {}): SendPayload =>
  buildPayload(jj, '/repo', { ...comment, ...input })

describe('renderPrompt', () => {
  it('names the file, the lines, the side and the diff, then the code and text', () => {
    expect(payload().prompt).toBe(
      'Review comment on src/a.ts, lines 42–45 (new side of `jj diff -r @-`), in lines 41–46:\n\n' +
        '```\nconst a = 1\nconst b = 2\n```\n\nwhy two?',
    )
  })

  it('says one line and the old side for a deletion', () => {
    const p = payload({
      side: 'deletions',
      lines: [7, 7],
      code: [{ lines: [7, 7], text: 'x' }],
    })
    expect(p.prompt).toMatch(
      /^Review comment on src\/a\.ts, line 7 \(old side of `jj diff -r @-`\), in line 7:/,
    )
  })

  it('fences code that has its own fences', () => {
    const p = payload({ code: [{ lines: [1, 1], text: 'say ```hi```' }] })
    expect(p.prompt).toContain('\n````\nsay ```hi```\n````\n')
  })

  it('shows each run of an excerpt with a gap between', () => {
    const p = payload({
      lines: [10, 50],
      code: [
        { lines: [8, 13], text: 'a' },
        { lines: [47, 52], text: 'b' },
      ],
    })
    expect(p.prompt).toBe(
      'Review comment on src/a.ts, lines 10–50 (new side of `jj diff -r @-`), in lines 8–13 and lines 47–52:\n\n' +
        '```\na\n```\n\n```\nb\n```\n\nwhy two?',
    )
  })

  it('marks the selected text in the excerpt', () => {
    const p = payload({
      lines: [2, 2],
      columns: [6, 11],
      code: [{ lines: [1, 3], text: 'one\nthe quick fox\nthree' }],
    })
    expect(p.prompt).toBe(
      'Review comment on src/a.ts, line 2 (new side of `jj diff -r @-`), on the text between ⟦ and ⟧, in lines 1–3:\n\n' +
        '```\none\nthe qu⟦ick f⟧ox\nthree\n```\n\nwhy two?',
    )
  })

  it('marks a selection that spans lines and runs', () => {
    const p = payload({
      lines: [2, 9],
      columns: [1, 2],
      code: [
        { lines: [1, 3], text: 'aa\nbb\ncc' },
        { lines: [8, 10], text: 'dd\nee\nff' },
      ],
    })
    expect(p.prompt).toContain('```\naa\nb⟦b\ncc\n```\n\n```\ndd\nee⟧\nff\n```')
  })

  it('shows the changes the lines commented on are in as unified diffs', () => {
    const p = payload({
      lines: [2, 9],
      code: [{ lines: [1, 10], text: 'a' }],
      changes: [
        { deletions: [2, 2], additions: [2, 3], diff: '-old\n+new\n+newer' },
        { deletions: null, additions: [9, 9], diff: '+added' },
      ],
    })
    expect(p.prompt).toBe(
      'Review comment on src/a.ts, lines 2–9 (new side of `jj diff -r @-`), in lines 1–10:\n\n' +
        '```\na\n```\n\n' +
        'Old line 2 became new lines 2–3:\n\n```diff\n-old\n+new\n+newer\n```\n\n' +
        'New line 9 was added.\n\nwhy two?',
    )
    expect(
      payload({ changes: [{ deletions: [4, 5], additions: null, diff: '-a\n-b' }] }).prompt,
    ).toContain('Old lines 4–5 were removed:\n\n```diff\n-a\n-b\n```')
    // On the deletions side, a pure removal is already in the excerpt, so the diff block is omitted.
    expect(
      payload({
        side: 'deletions',
        changes: [{ deletions: [4, 5], additions: null, diff: '-a\n-b' }],
      }).prompt,
    ).toContain('Old lines 4–5 were removed.\n\nwhy two?')
    // Removed lines with no numbers, as a merge's combined diff has.
    expect(
      payload({ changes: [{ deletions: null, additions: [3, 3], diff: '-a\n-b\n+c' }] })
        .prompt,
    ).toContain('Removed lines became new line 3:\n\n```diff\n-a\n-b\n+c\n```')
  })

  it('handles a comment with no anchor', () => {
    const p = payload({ file: null, side: null, lines: null, code: null })
    expect(p.prompt).toBe('Review comment on `jj diff -r @-`:\n\nwhy two?')
  })

  it('is the same function the payload uses', () => {
    const { prompt, ...rest } = payload()
    expect(renderPrompt(rest)).toBe(prompt)
  })
})

describe('buildPayload', () => {
  it('carries the contract fields', () => {
    const { prompt: _, ...rest } = payload()
    expect(rest).toEqual({
      version: 1,
      root: '/repo',
      diff: { command: 'jj diff -r @-', toWorkingCopy: false },
      file: 'src/a.ts',
      side: 'additions',
      lines: [42, 45],
      columns: null,
      code: [{ lines: [41, 46], text: 'const a = 1\nconst b = 2' }],
      changes: null,
      blob: 'abc123',
      text: 'why two?',
    })
  })

  it("has a patch's label for the command", () => {
    const patch = { vcs: null, label: 'stdin', read: () => '' }
    expect(buildPayload(patch, '/repo', comment)).toMatchObject({
      diff: { command: 'stdin', toWorkingCopy: false },
      prompt: expect.stringContaining('(new side of `stdin`)'),
    })
  })
})

describe('runSend', () => {
  const opts = { cwd: dir, env: { SKEPSIS_URL: 'http://localhost:1', SKEPSIS_ROOT: dir } }

  it('pipes the payload as JSON and reports stdout', async () => {
    const out = join(dir, 'stdin.json')
    const result = await runSend(`cat > ${out}; echo sent; echo more`, payload(), opts)
    expect(result).toEqual({ ok: true, output: 'sent\nmore' })
    expect(JSON.parse(await readFile(out, 'utf8'))).toEqual(payload())
  })

  it('runs in cwd with SKEPSIS_URL and SKEPSIS_ROOT set', async () => {
    const result = await runSend('echo "$PWD $SKEPSIS_URL $SKEPSIS_ROOT"', payload(), opts)
    expect(result).toEqual({
      ok: true,
      output: `${await realpath(dir)} http://localhost:1 ${dir}`,
    })
  })

  it('reports stderr on a nonzero exit, or the status without any', async () => {
    expect(await runSend('echo nope >&2; exit 1', payload(), opts)).toEqual({
      ok: false,
      error: 'nope',
    })
    expect(await runSend('exit 3', payload(), opts)).toEqual({
      ok: false,
      error: '--send command exited with 3',
    })
  })

  it('gives stdout with the status where stderr is empty', async () => {
    expect(await runSend('echo "bad request"; exit 2', payload(), opts)).toStrictEqual({
      ok: false,
      error: '--send command exited with 2',
      output: 'bad request',
    })
    expect(
      await runSend('echo ignored; echo nope >&2; exit 1', payload(), opts),
    ).toStrictEqual({
      ok: false,
      error: 'nope',
    })
  })

  it('kills a command that runs past the timeout, with what it started', async () => {
    const start = Date.now()
    const result = await runSend('sleep 30', payload(), { ...opts, timeoutMs: 200 })
    expect(result).toEqual({ ok: false, error: '--send command timed out after 0.2 s' })
    expect(Date.now() - start).toBeLessThan(5000)
  })

  it('caps output', async () => {
    const result = await runSend('head -c 100000 /dev/zero | tr "\\0" x', payload(), {
      ...opts,
      maxOutput: 1000,
    })
    expect(result.ok && result.output.length).toBe(1000)
  })

  it("doesn't mind a command that ignores stdin", async () => {
    expect(await runSend('true', payload(), opts)).toEqual({ ok: true, output: '' })
  })
})

describe('callSend', () => {
  it('reports a rejection as an error', async () => {
    expect(await callSend(() => Promise.reject(new Error('no agent')), payload())).toEqual({
      ok: false,
      error: 'no agent',
    })
  })

  it('reports a synchronous throw as an error, and nothing more at the timeout', async () => {
    const result = await callSend(
      () => {
        throw new Error('offline')
      },
      payload(),
      15,
    )
    expect(result).toEqual({ ok: false, error: 'offline' })
    // Past the timeout, where a rejection nothing handles fails the run
    await new Promise((resolve) => setTimeout(resolve, 50))
  })

  it('aborts the signal and fails a send that never settles', async () => {
    let signal: AbortSignal | undefined
    const hang = (_: SendPayload, s: AbortSignal) => {
      signal = s
      return new Promise<void>(() => {})
    }
    expect(await callSend(hang, payload(), 50)).toEqual({
      ok: false,
      error: 'send timed out after 0.05 s',
    })
    expect(signal?.aborted).toBe(true)
  })

  it('reports the timeout, not the error from aborted work', async () => {
    const result = await callSend(
      (_, signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
      payload(),
      50,
    )
    expect(result).toEqual({
      ok: false,
      error: 'send timed out after 0.05 s',
    })
  })
})

describe('oneAtATime', () => {
  it('starts each call when the one before it settles, in call order', async () => {
    const events: string[] = []
    const send = oneAtATime(async (p: SendPayload): Promise<SendResult> => {
      events.push(`start ${p.text}`)
      // The first send is the slow one, so without the queue it would finish last.
      await new Promise((resolve) => setTimeout(resolve, p.text === 'one' ? 50 : 0))
      events.push(`end ${p.text}`)
      return p.text === 'one' ? { ok: false, error: 'failed' } : { ok: true, output: '' }
    })
    const results = await Promise.all([
      send(payload({ text: 'one' })),
      send(payload({ text: 'two' })),
    ])
    expect(events).toEqual(['start one', 'end one', 'start two', 'end two'])
    // A failed send doesn't stop the next one.
    expect(results).toEqual([
      { ok: false, error: 'failed' },
      { ok: true, output: '' },
    ])
  })
})
