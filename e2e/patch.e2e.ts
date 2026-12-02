/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startCli } from '../testUtil.ts'
import { browserTest, expect } from './fixtures.ts'

/** `diff -u` output for a.ts, which has no git header and no blob IDs */
const patch = (two: string) =>
  [
    '--- a.ts\t2026-12-01 10:00:00',
    '+++ a.ts\t2026-12-02 10:00:00',
    '@@ -1,3 +1,3 @@',
    ' const one = 1',
    '-const two = 2',
    `+const two = ${two}`,
    ' const three = 3',
    '',
  ].join('\n')

/** `skepsis --patch change.diff --send …` in a directory that isn't a
 *  repository, with the page open */
const test = browserTest.extend<{ dir: string }>({
  dir: [
    async ({ page }, use) => {
      const dir = await realpath(await mkdtemp(join(tmpdir(), 'skepsis-e2e-patch-')))
      await writeFile(join(dir, 'change.diff'), patch('22'))
      // HOME holds the viewed state.
      const env = { ...process.env, HOME: dir }
      const args = ['--patch', 'change.diff', '--send', 'cat >> sent.jsonl']
      const { proc, url } = await startCli(dir, args, env)
      const pageUrl = new URL(url)
      pageUrl.searchParams.set('poll-ms', '200')
      await page.goto(pageUrl.href)
      await page.locator('.file-header').first().waitFor()
      await use(dir)
      proc.kill()
      await rm(dir, { recursive: true, force: true })
    },
    { auto: true },
  ],
})

test('shows the patch with inline comments and line expansion off', async ({ page }) => {
  await expect(page.locator('.file-header-name')).toHaveText(['a.ts'])
  await expect(page.getByText('const two = 22')).toBeVisible()
  await expect(page.locator('.diff-command')).toHaveText('change.diff')

  await page.getByRole('button', { name: 'Expand all lines' }).hover()
  await expect(page.getByText("Line expansion isn't available for patches")).toBeVisible()

  await expect(
    page.getByText('Inline comments are off for this diff, but Send still works.'),
  ).toBeVisible()
  await page.getByRole('link', { name: 'Learn more' }).click()
  await expect(page.getByText('A patch has no working copy')).toBeVisible()
})

test('viewed state persists across reload', async ({ page }) => {
  const viewed = page.locator('.viewed-button').first()
  await viewed.click()
  await expect(viewed).toHaveClass(/checked/)
  await page.reload()
  await expect(page.locator('.viewed-button').first()).toHaveClass(/checked/)
})

test('the comment box sends, and has no inline comment', async ({ page, dir }) => {
  await page.keyboard.press('j')
  await page.keyboard.press('c')
  await expect(page.getByText('Inline comments are off for patches')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Comment', exact: true })).toBeDisabled()
  await page.getByPlaceholder('Leave a review comment').fill('why 22?')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByText('Sent', { exact: true })).toBeVisible()

  const [payload] = (await readFile(join(dir, 'sent.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  expect(payload).toMatchObject({
    root: dir,
    diff: { command: 'change.diff', toWorkingCopy: false },
    file: 'a.ts',
    text: 'why 22?',
  })
})

test('rewriting the file shows that the diff changed', async ({ page, dir }) => {
  await writeFile(join(dir, 'change.diff'), patch('222'))
  await expect(page.getByText('The diff changed on disk')).toBeVisible()
  await page.getByRole('button', { name: 'Refresh' }).click()
  await expect(page.getByText('const two = 222')).toBeVisible()
})
