/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { expect, test, type Locator } from './fixtures.ts'

// review.md is untracked, so it stays out of the diff it describes
test.use({ cliArgs: ['--walkthrough', 'review.md'], pollMs: 200 })

const WALKTHROUGH = `# Greetings

Why this change.

## Start with the text

The **text** file comes first.

@file b.txt
@file nope.ts
`

test('the walkthrough shows once written, orders the diff, and leaves out nothing', async ({
  page,
  repo,
}) => {
  const banner = page.locator('.wt-banner')
  const cards = page.locator('.wt-card')
  await expect(banner.locator('.wt-notice')).toHaveText("review.md doesn't exist yet")

  // Written after the page opened: polling picks it up without a refresh
  await repo.write('review.md', WALKTHROUGH)
  await expect(banner.locator('h2')).toHaveText('Greetings')
  await expect(banner.locator('.wt-problems summary')).toHaveText(
    '1 problem in the walkthrough',
  )
  await expect(cards.locator('.wt-group-title')).toHaveText([
    '1Start with the text',
    'Not in the walkthrough',
  ])
  await expect(cards.locator('.wt-prose strong')).toHaveText('text')
  // Walkthrough order, with the file it leaves out after its groups
  await expect(page.locator('.file-header-path')).toHaveText(['b.txt', 'a.ts'])

  // The active group lists its files, with line counts and a checkbox that
  // marks each viewed, as the file header's does
  const active = page.locator('.wt-card.active')
  await expect(active.locator('.wt-file-name')).toHaveText('b.txt+1')
  await expect(active.locator('.wt-file.focused .wt-file-name')).toHaveText('b.txt+1')
  const box = active.getByRole('checkbox', { name: 'Viewed b.txt' })
  await box.check()
  await expect(active.locator('.wt-count')).toHaveText('1/1')
  await expect(page.locator('.progress-count')).toContainText('1/2')
  await box.uncheck()
  await expect(active.locator('.wt-count')).toHaveText('0/1')
  await expect(page.locator('.progress-count')).toContainText('0/2')

  // The file tree goes back to path order. (The checkbox still has focus,
  // which mustn't stop shortcuts.)
  await page.keyboard.press('w')
  await expect(cards).toHaveCount(0)
  await expect(banner).toBeHidden()
  await expect(page.locator('.file-header-path')).toHaveText(['a.ts', 'b.txt'])
  await page.keyboard.press('w')
  await expect(page.locator('.file-header-path')).toHaveText(['b.txt', 'a.ts'])

  // A card's title focuses its group's first file
  await cards.getByRole('button', { name: 'Not in the walkthrough' }).click()
  await expect(page.locator('.file-header.focused .file-header-path')).toHaveText('a.ts')
  await expect(page.locator('.wt-card.active .wt-group-title')).toHaveText(
    'Not in the walkthrough',
  )
})

/** 80 lines, long enough that a file is taller than its card */
const long = (tag: string) =>
  Array.from({ length: 80 }, (_, i) => `const ${tag}${i} = ${i}`).join('\n') + '\n'

const top = async (l: Locator) => (await l.boundingBox())!.y

test.describe('with long files', () => {
  test.use({
    repoFiles: {
      committed: { 'a.ts': '', 'b.ts': '' },
      working: { 'a.ts': long('a'), 'b.ts': long('b') },
    },
  })

  test('cards line up with their files, collapse when inactive, and scroll with the diff', async ({
    page,
    repo,
  }) => {
    await repo.write(
      'review.md',
      '## First\n\nAbout a.\n\n@file a.ts\n\n## Second\n\nAbout b.\n\n@file b.ts\n',
    )
    const card = (name: string) => page.locator('.wt-card', { hasText: name })
    const header = (name: string) =>
      page.locator('.file-header', {
        has: page.locator('.file-header-path', { hasText: name }),
      })
    const aboutA = page.getByText('About a.')
    const aboutB = page.getByText('About b.')
    await expect(card('First')).toBeVisible()

    // At rest the active card starts level with its file, and shows its
    // prose. The other is a one-line row, stacked at the bottom while its
    // file is below the view.
    await expect
      .poll(async () => (await top(card('First'))) - (await top(header('a.ts'))))
      .toBe(0)
    await expect(aboutA).toBeVisible()
    await expect(card('Second')).toBeVisible()
    await expect(aboutB).toBeHidden()
    const margin = (await page.locator('.walkthrough-margin').boundingBox())!
    // (within a pixel: the margin's height can be fractional)
    await expect
      .poll(async () => {
        const box = (await card('Second').boundingBox())!
        return Math.abs(margin.y + margin.height - (box.y + box.height) - 6)
      })
      .toBeLessThanOrEqual(1)

    // A wheel over the margin scrolls the diff, and the active card stays
    // pinned while its file is on screen
    await page.mouse.move(margin.x + margin.width / 2, margin.y + margin.height / 2)
    await page.mouse.wheel(0, 600)
    const scroller = page.locator('.codeview-root')
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(500)
    await expect.poll(async () => (await top(card('First'))) - margin.y).toBe(6)

    // With b.ts mid-view, its row lines up with it
    await scroller.evaluate((el) => (el.scrollTop += 900))
    await header('b.ts').waitFor()
    const midway = (await top(header('b.ts'))) - margin.y - 250
    await scroller.evaluate((el, by) => (el.scrollTop += by), midway)
    await expect
      .poll(async () => Math.abs((await top(card('Second'))) - (await top(header('b.ts')))))
      .toBeLessThan(1)

    // ] makes the next group active, and a row's title goes back
    await page.keyboard.press(']')
    await expect(page.locator('.file-header.focused .file-header-path')).toHaveText('b.ts')
    await expect(aboutB).toBeVisible()
    await expect(aboutA).toBeHidden()
    // The closed card's files can't be reached (or scroll the margin by
    // taking focus)
    await expect(card('First').getByRole('checkbox')).toHaveCount(0)
    await card('First').getByRole('button').click()
    await expect(page.locator('.file-header.focused .file-header-path')).toHaveText('a.ts')
    await expect(aboutA).toBeVisible()
    await page.keyboard.press('[')
    await expect(page.locator('.file-header.focused .file-header-path')).toHaveText('a.ts')

    // Focus or scrollIntoView can scroll the margin despite overflow: hidden,
    // which would shift every card; it snaps back
    const marginEl = page.locator('.walkthrough-margin')
    await marginEl.evaluate((el) => (el.scrollTop = 300))
    await expect.poll(() => marginEl.evaluate((el) => el.scrollTop)).toBe(0)
  })

  // The banner spans the margin, and a card too tall to sit beside its file
  // used to be moved up over the banner's text
  test('cards stay below a tall banner', async ({ page, repo }) => {
    const intro = 'An introduction long enough to fill several lines. '.repeat(12)
    const prose = 'Prose long enough to make this card taller than the room. '.repeat(24)
    await repo.write(
      'review.md',
      `# Title\n\n${intro}\n\n## First\n\n${prose}\n\n@file a.ts\n\n## Second\n\n@file b.ts\n`,
    )
    const card = page.locator('.wt-card.active')
    await expect(card).toBeVisible()
    const bannerBottom = async () => {
      const b = (await page.locator('.wt-banner').boundingBox())!
      return b.y + b.height
    }
    await expect
      .poll(async () => (await top(card)) - (await bannerBottom()))
      .toBeGreaterThanOrEqual(0)
    // Every card that shows is below it
    for (const c of await page.locator('.wt-card').all())
      if (await c.isVisible())
        expect((await c.boundingBox())!.y).toBeGreaterThanOrEqual(await bannerBottom())
  })
})

test.describe('with a run of collapsed files', () => {
  const gen = Array.from({ length: 8 }, (_, i) => `g${i}.ts`)
  test.use({
    repoFiles: {
      committed: {
        '.gitattributes': gen.map((g) => `${g} linguist-generated=true\n`).join(''),
      },
      working: {
        'a.ts': long('a'),
        ...Object.fromEntries(gen.map((g) => [g, 'x\n'])),
        'z.ts': long('z'),
      },
    },
  })

  // The banner's room above the first file used to be CodeView's paddingTop,
  // which CodeView leaves out when it works out which files to render. That
  // left almost nothing rendered above the view, and CodeView's sticky
  // container then drew every file too high, so a file jumped to landed
  // partly or wholly under the top edge. (The scroller's bottom padding made
  // it worse, since browsers inset sticky elements by it.)
  test('n puts each file at the top of the diff, not under it', async ({ page, repo }) => {
    await repo.write(
      'review.md',
      `# Title\n\n${'An introduction long enough to make the banner tall. '.repeat(8)}\n\n## All\n\n` +
        ['a.ts', ...gen, 'z.ts'].map((f) => `@file ${f}`).join('\n') +
        '\n',
    )
    await expect(page.locator('.wt-card.active')).toBeVisible()
    const scroller = page.locator('.codeview-root')
    /* oxlint-disable no-await-in-loop -- each step follows the last */
    for (const name of gen) {
      await page.keyboard.press('n')
      await expect(page.locator('.file-header.focused .file-header-path')).toHaveText(name)
      await expect
        .poll(async () => {
          const header = (await page.locator('.file-header.focused').boundingBox())!
          return Math.round(header.y - (await scroller.boundingBox())!.y)
        })
        // CodeView can still draw them a few pixels high (its sticky
        // container's random jitter), but no more
        .toBeGreaterThanOrEqual(-8)
    }
    /* oxlint-enable no-await-in-loop */
  })
})

test.describe('with a review comment', () => {
  test.use({
    repoFiles: {
      committed: { 'a.ts': 'const a = 1\n', 'b.ts': 'const b = 1\n' },
      working: {
        'a.ts': 'const a = 2\n// <review>\n// why 2?\n// </review>\n',
        'b.ts': 'const b = 2\n',
      },
    },
  })

  test('groups and files with comments are marked', async ({ page, repo }) => {
    await repo.write('review.md', '## Has one\n\n@file a.ts\n\n## Has none\n\n@file b.ts\n')
    const card = (name: string) => page.locator('.wt-card', { hasText: name })
    await expect(card('Has one').locator('h3').getByRole('img')).toHaveAccessibleName(
      '1 comment',
    )
    await expect(
      card('Has one').locator('.wt-file').getByRole('img', { name: '1 comment' }),
    ).toBeVisible()
    await expect(card('Has none').locator('.wt-comments')).toHaveCount(0)
  })
})

test('walkthrough markdown never becomes markup or script links', async ({
  page,
  repo,
}) => {
  await repo.write(
    'review.md',
    '## G\n\n<img src=x onerror="window.pwned=1"> and [link](javascript:window.pwned=1)\n\n@file a.ts\n',
  )
  const prose = page.locator('.wt-card .wt-prose')
  await expect(prose).toContainText('<img src=x onerror="window.pwned=1">')
  await expect(prose.locator('img')).toHaveCount(0)
  await expect(prose.locator('a')).toHaveCount(0)
  await prose.getByText('link').click()
  expect(await page.evaluate(() => 'pwned' in window)).toBe(false)
})
