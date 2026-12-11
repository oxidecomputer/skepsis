/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { realpath } from 'node:fs/promises'
import { basename } from 'node:path'
import type { Locator, Page } from '@playwright/test'

import { expect, LONG_LINES, setPlatform, test, WORKING } from './fixtures.ts'

async function selectText(page: Page, locator: Locator) {
  await locator.waitFor()
  const box = (await locator.boundingBox())!
  await page.mouse.move(box.x + 1, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2, { steps: 10 })
  await page.mouse.up()
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBeTruthy()
}

test('renders the diff', async ({ page }) => {
  await expect(page.locator('.file-header-name')).toHaveText(['a.ts', 'b.txt'])
  await expect(page.getByText('const four = 4')).toBeVisible()
  await expect(page.getByText('world')).toBeVisible()
})

test.describe('with --split-mode unified', () => {
  test.use({ cliArgs: ['--split-mode', 'unified'] })

  test('starts unified on a wide window, and s still toggles', async ({ page }) => {
    const unified = page.locator('code[data-unified]')
    const split = page.locator('code[data-additions]')
    await expect(unified.first()).toBeVisible()
    await expect(split).toHaveCount(0)

    // The test window is wide enough for responsive to mean split.
    await page.keyboard.press('s')
    await expect(page.getByText('Split mode:')).toContainText('responsive')
    await expect(split.first()).toBeVisible()
    await expect(unified).toHaveCount(0)
  })
})

test('the header shows the directory and copies its path', async ({ page, repo }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (t: string) => void ((window as { copied?: string }).copied = t),
      },
    })
  })
  await page.reload()
  // The CLI's cwd is the resolved path (macOS's tmpdir is under a symlink).
  const dir = await realpath(repo.dir)
  const source = page.locator('.diff-source')
  await expect(source.locator('.diff-dir')).toHaveText(basename(dir))
  await source.hover()
  await expect(page.locator('.diff-source-popup')).toContainText(dir)
  await page.getByRole('button', { name: 'Copy directory path' }).click()
  expect(await page.evaluate(() => (window as { copied?: string }).copied)).toBe(dir)
})

test('empty files and pure renames explain their contents and collapse normally', async ({
  page,
}) => {
  await page.route('**/api/diff', async (route) => {
    const response = await route.fetch()
    const data = await response.json()
    await route.fulfill({
      json: {
        ...data,
        commentsEnabled: false,
        patch: `diff --git a/empty.txt b/empty.txt
new file mode 100644
index 0000000..e69de29
diff --git a/deleted-empty.txt b/deleted-empty.txt
deleted file mode 100644
index e69de29..0000000
diff --git a/binary.bin b/binary.bin
new file mode 100644
index 0000000..1234567
Binary files /dev/null and b/binary.bin differ
diff --git a/old-name.txt b/renamed.txt
similarity index 100%
rename from old-name.txt
rename to renamed.txt
`,
        fileHashes: {
          'empty.txt': 'e69de29',
          'deleted-empty.txt': '0000000',
          'binary.bin': '1234567',
        },
        viewed: {},
      },
    })
  })
  await page.reload()

  const messages = page.getByText('File is empty', { exact: true })
  await expect(messages).toHaveCount(2)
  async function checkCollapse(file: string) {
    const diff = page.locator('diffs-container').filter({
      has: page.locator('.file-header-name').getByText(file, { exact: true }),
    })
    await expect(diff.getByText('File is empty')).toBeVisible()
    await diff.locator('.collapse-chevron').click()
    await expect(diff.getByText('File is empty')).toBeHidden()
    await diff.locator('.collapse-chevron').click()
    await expect(diff.getByText('File is empty')).toBeVisible()
  }
  await checkCollapse('empty.txt')
  await checkCollapse('deleted-empty.txt')

  await page.keyboard.press('s')
  await expect(messages).toHaveCount(2)
  await expect(messages.first()).toBeVisible()
  await expect(messages.last()).toBeVisible()

  const renamed = page.locator('diffs-container').filter({
    has: page.locator('.file-header-name', { hasText: 'renamed.txt' }),
  })
  await expect(renamed.locator('.file-header-name')).toHaveText(
    'old-name.txt → renamed.txt',
  )
  await expect(renamed.getByText('File renamed without changes')).toBeVisible()
})

test('header clicks work after selecting code', async ({ page }) => {
  const header = page.locator('.file-header').first()
  // This regression needs an existing selection, independent of mouse-drag
  // timing while the syntax highlighter replaces the code rows.
  await expect
    .poll(() =>
      page.getByText('const four = 4').evaluate((line) => {
        const range = document.createRange()
        range.selectNodeContents(line)
        const selection = window.getSelection()!
        selection.removeAllRanges()
        selection.addRange(range)
        return selection.toString()
      }),
    )
    .toContain('const four = 4')

  await header.locator('.collapse-chevron').click()
  await expect(header.locator('.collapse-chevron')).toHaveClass(/collapsed/)
  await expect(page.getByText('const four = 4')).toBeHidden()
  await header.click({ position: { x: 300, y: 15 } })
  await expect(page.getByText('const four = 4')).toBeVisible()
})

test('selecting a filename preserves the selection and the next header click works', async ({
  page,
}) => {
  const header = page.locator('.file-header').first()
  await selectText(page, header.locator('.file-header-name'))
  await expect(header.locator('.collapse-chevron')).not.toHaveClass(/collapsed/)
  await expect(page.getByText('const four = 4')).toBeVisible()

  await header.locator('.collapse-chevron').click()
  await expect(page.getByText('const four = 4')).toBeHidden()
})

test('typing in file search does not trigger diff shortcuts', async ({ page }) => {
  const search = page.locator('.file-tree input')
  await search.click()
  await search.pressSequentially('review')
  await expect(search).toHaveValue('review')
  await expect(page.locator('.viewed-button.checked')).toHaveCount(0)
  await expect(page.locator('.collapse-chevron.collapsed')).toHaveCount(0)
})

for (const area of ['code', 'gutter', 'header'] as const) {
  test(`clicking the diff ${area} after searching restores file shortcuts`, async ({
    page,
  }) => {
    const search = page.locator('.file-tree input')
    await search.click()
    await search.pressSequentially('a.ts')
    await expect(search).toHaveValue('a.ts')

    if (area === 'code') {
      await page.getByText('const four = 4').click()
    } else if (area === 'gutter') {
      await page
        .locator('diffs-container')
        .first()
        .locator('[data-gutter] [data-column-number]')
        .first()
        .click()
    } else {
      await page
        .locator('.file-header')
        .first()
        .click({ position: { x: 300, y: 15 } })
    }

    await expect(search).not.toBeFocused()
    await page.keyboard.press('n')
    await expect(page.locator('.file-header.focused .file-header-name')).toHaveText('b.txt')
    await expect(search).not.toHaveValue(/n/)
  })
}

test('viewed state persists across reload', async ({ page }) => {
  const viewed = page.locator('.viewed-button').first()
  await expect(viewed).not.toHaveClass(/checked/)
  await viewed.click()
  await expect(viewed).toHaveClass(/checked/)
  await page.reload()
  await expect(page.locator('.viewed-button').first()).toHaveClass(/checked/)
})

test('comment appears in the diff without a reload', async ({ page, repo }) => {
  // j snaps the line cursor to the first visible line of the focused file,
  // c opens the comment form there.
  await page.keyboard.press('j')
  await page.keyboard.press('c')
  const textarea = page.getByPlaceholder('Leave a review comment')
  await textarea.fill('looks wrong')
  await page.getByRole('button', { name: 'Comment' }).click()

  await expect(page.getByText('// looks wrong')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Resolve comment' })).toBeVisible()
  expect(await repo.read('a.ts')).toBe(
    'const one = 1\n// <review>\n// looks wrong\n// </review>\nconst two = 22\nconst three = 3\nconst four = 4\n',
  )
})

test.describe('JSX review comments', () => {
  const lines = ['const v = (', '  <div>', '    <p>hello</p>', '  </div>', ')', '']
  const original = lines.join('\n')
  test.use({ repoFiles: { committed: {}, working: { 'View.tsx': original } } })

  test('inserts, recognizes, and resolves a comment among JSX children', async ({
    page,
    repo,
  }) => {
    await page.keyboard.press('j')
    await page.keyboard.press('j')
    await page.keyboard.press('j')
    await page.keyboard.press('c')
    await expect(page.locator('.comment-form-note')).toHaveText(
      'Comment marker: // in code, {/* */} in JSX',
    )
    await page.getByPlaceholder('Leave a review comment').fill('looks wrong')
    await page.getByRole('button', { name: 'Comment' }).click()

    await expect(page.getByText('{/* looks wrong */}')).toBeVisible()
    const resolve = page.getByRole('button', { name: 'Resolve comment' })
    await expect(resolve).toBeVisible()
    expect(await repo.read('View.tsx')).toBe(
      lines
        .toSpliced(
          3,
          0,
          '    {/* <review> */}',
          '    {/* looks wrong */}',
          '    {/* </review> */}',
        )
        .join('\n'),
    )

    await resolve.click()
    await expect(resolve).toBeHidden()
    expect(await repo.read('View.tsx')).toBe(original)
  })
})

test('a comment on several lines counts them, and the page marks them', async ({
  page,
  repo,
}) => {
  const a = page.locator('diffs-container').first()
  const number = (n: number) => a.locator(`[data-additions] [data-column-number="${n}"]`)
  // Drag from the "+" on line 1 down to line 3
  await expect(async () => {
    await number(1).hover()
    await expect(number(1).locator('[data-gutter-utility-slot]')).toBeVisible({
      timeout: 1000,
    })
  }).toPass()
  const start = (await number(1).locator('[data-gutter-utility-slot]').boundingBox())!
  const end = (await number(3).boundingBox())!
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2)
  await page.mouse.down()
  await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 10 })
  await page.mouse.up()
  await page.getByPlaceholder('Leave a review comment').fill('these three')
  await page.getByRole('button', { name: 'Comment' }).click()

  await expect(page.getByText('// these three')).toBeVisible()
  expect(await repo.read('a.ts')).toBe(
    'const one = 1\nconst two = 22\nconst three = 3\n// <review covers="3 lines above">\n// these three\n// </review>\nconst four = 4\n',
  )
  // The marking comes from the file, so it survives a reload
  await page.reload()
  await expect(a.getByText('Lines 1–3')).toBeVisible()
  await expect(
    a.locator('[data-additions] [data-review-target][data-column-number]'),
  ).toHaveText(['1', '2', '3'])
  await expect(number(7)).not.toHaveAttribute('data-review-target')
  // The rail joins them to the comment, down through its Resolve row
  await expect(
    a.locator('[data-gutter-buffer="annotation"][data-review-rail]'),
  ).toHaveCount(1)
})

const focusedName = (page: Page) => page.locator('.file-header.focused .file-header-name')
const activeLine = (page: Page, i: number) =>
  page.locator('diffs-container').nth(i).locator('[data-editor-active-line]').first()

test.describe('j/k across files', () => {
  test('continue past the end of a file into the next', async ({ page }) => {
    // a.ts has lines 1-4 in the diff; j snaps to 1, then steps to 4.
    await page.keyboard.press('j')
    await page.keyboard.press('j')
    await page.keyboard.press('j')
    await page.keyboard.press('j')
    await expect(activeLine(page, 0)).toHaveAttribute('data-column-number', '4')
    await page.keyboard.press('j')
    await expect(focusedName(page)).toHaveText('b.txt')
    await expect(activeLine(page, 1)).toHaveAttribute('data-column-number', '1')
    await page.keyboard.press('k')
    await expect(focusedName(page)).toHaveText('a.ts')
    await expect(activeLine(page, 0)).toHaveAttribute('data-column-number', '4')
  })

  test('j moves from a collapsed file to the next expanded one', async ({ page }) => {
    // Marking a.ts viewed collapses it and leaves focus on it.
    await page.keyboard.press('j')
    await expect(activeLine(page, 0)).toBeVisible()
    await page.keyboard.press('v')
    await page.keyboard.press('j')
    await expect(focusedName(page)).toHaveText('b.txt')
    await expect(activeLine(page, 1)).toHaveAttribute('data-column-number', '1')
  })

  test('k moves from a collapsed file to the previous expanded one', async ({ page }) => {
    await page.keyboard.press('n')
    await expect(focusedName(page)).toHaveText('b.txt')
    await page.keyboard.press('v')
    await page.keyboard.press('k')
    await expect(focusedName(page)).toHaveText('a.ts')
    await expect(activeLine(page, 0)).toHaveAttribute('data-column-number', '4')
  })
})

// The line cursor must not pin the gutter "+" to its line: hovering another
// line in the same file moves the "+" there.
test('the gutter + follows the pointer with the line cursor in the file', async ({
  page,
}) => {
  await page.keyboard.press('j')
  const a = page.locator('diffs-container').first()
  const lineNumber = (n: number) =>
    a
      .locator(
        `[data-additions] [data-column-number="${n}"], [data-unified] [data-column-number="${n}"]`,
      )
      .first()
  await expect(lineNumber(1)).toHaveAttribute('data-editor-active-line')

  // A re-render shortly after load can drop the hovered "+", so hover again
  // until it shows. With the cursor pinning it, no number of hovers would.
  await expect(async () => {
    await lineNumber(3).hover()
    await lineNumber(4).hover()
    await expect(lineNumber(4).locator('[data-gutter-utility-slot]')).toBeVisible({
      timeout: 1000,
    })
  }).toPass()
  await expect(lineNumber(1).locator('[data-gutter-utility-slot]')).toHaveCount(0)
})

test('the gutter + follows the pointer after a comment box is canceled', async ({
  page,
}) => {
  const a = page.locator('diffs-container').first()
  const lineNumber = (n: number) =>
    a
      .locator(
        `[data-additions] [data-column-number="${n}"], [data-unified] [data-column-number="${n}"]`,
      )
      .first()
  await expect(async () => {
    await lineNumber(2).hover()
    await lineNumber(2).locator('[data-gutter-utility-slot]').click({ timeout: 1000 })
  }).toPass()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByPlaceholder('Leave a review comment')).toBeHidden()

  await expect(async () => {
    await lineNumber(3).hover()
    await lineNumber(4).hover()
    await expect(lineNumber(4).locator('[data-gutter-utility-slot]')).toBeVisible({
      timeout: 1000,
    })
  }).toPass()
  await expect(lineNumber(2).locator('[data-gutter-utility-slot]')).toHaveCount(0)
})

test('resolving a comment removes it', async ({ page, repo }) => {
  await repo.write(
    'a.ts',
    'const one = 1\n// <review>\n// looks wrong\n// </review>\nconst two = 22\nconst three = 3\nconst four = 4\n',
  )
  await page.reload()
  await expect(page.getByText('// looks wrong')).toBeVisible()

  await page.getByRole('button', { name: 'Resolve comment' }).click()

  await expect(page.getByText('// looks wrong')).toBeHidden()
  await expect(page.getByRole('button', { name: 'Resolve comment' })).toBeHidden()
  expect(await repo.read('a.ts')).toBe(WORKING['a.ts'])
})

test('file tree navigates and collapses', async ({ page }) => {
  const tree = page.locator('.file-tree')
  // Row text is duplicated for the tree's middle-truncation, so match names.
  await expect(tree.getByRole('treeitem', { name: 'a.ts' })).toBeVisible()
  await expect(tree.getByRole('treeitem', { name: 'b.txt' })).toBeVisible()
  await expect(tree.getByRole('treeitem')).toHaveCount(2)

  // Clicking a row focuses that file in the diff.
  await tree.getByRole('treeitem', { name: 'b.txt' }).click()
  await expect(page.locator('.file-header.focused .file-header-name')).toHaveText('b.txt')

  // The toggle hides the tree, and the choice survives a reload.
  await page.getByRole('button', { name: 'Hide file tree' }).click()
  await expect(tree).toBeHidden()
  await page.reload()
  await page.locator('.file-header').first().waitFor()
  await expect(page.locator('.file-tree')).toBeHidden()
  await page.getByRole('button', { name: 'Show file tree' }).click()
  await expect(page.locator('.file-tree')).toBeVisible()
})

test.describe('generated files', () => {
  test.use({
    repoFiles: {
      committed: { '.gitattributes': 'gen.ts linguist-generated=true\n' },
      working: {
        'gen.ts': 'export const x = 1\n',
        'Cargo.lock': 'lock\n',
        'src.ts': 'hi\n',
      },
    },
  })

  test('start collapsed and labeled', async ({ page }) => {
    const names = (selector: string) => page.locator(`${selector} .file-header-name`)
    await expect(names('.file-header')).toHaveText(['Cargo.lock', 'gen.ts', 'src.ts'])
    await expect(names('.file-header:has(.collapse-chevron.collapsed)')).toHaveText([
      'Cargo.lock',
      'gen.ts',
    ])
    await expect(names('.file-header:has(.generated-label)')).toHaveText([
      'Cargo.lock',
      'gen.ts',
    ])
  })
})

test.describe('long file names', () => {
  const name = 'a_file_name_long_enough_to_be_truncated_in_the_tree_sidebar.ts'
  test.use({ repoFiles: { committed: {}, working: { [name]: 'hello\n' } } })

  test('keep the viewed check visible in the tree', async ({ page }) => {
    await page.locator('.viewed-button').click()
    const row = page.locator('.file-tree').getByRole('treeitem', { name })
    const check = row.locator('[data-item-section="decoration"]')
    // The library lets the decoration shrink to nothing when the name overflows.
    await expect
      .poll(async () => (await check.boundingBox())?.width)
      .toBeGreaterThanOrEqual(14)
  })
})

test('cmd/ctrl+k focuses the file search, opening the tree if needed', async ({ page }) => {
  // Playwright pierces the tree's open shadow root, so the input is reachable.
  const search = page.locator('.file-tree input')
  await page.locator('.file-header').first().waitFor()
  await page.keyboard.press('ControlOrMeta+k')
  await expect(search).toBeFocused()

  await page.getByRole('button', { name: 'Hide file tree' }).click()
  await expect(page.locator('.file-tree')).toBeHidden()
  await page.keyboard.press('ControlOrMeta+k')
  await expect(page.locator('.file-tree')).toBeVisible()
  await expect(page.locator('.file-tree input')).toBeFocused()
})

for (const [platform, search, find, submit] of [
  ['macOS', '⌘K', '⌘F', '⌘⏎'],
  ['Windows', 'Ctrl+K', 'Ctrl+F', 'Ctrl+Enter'],
] as const) {
  test(`shortcut labels on ${platform}`, async ({ page }) => {
    await setPlatform(page, platform)
    await page.keyboard.press('?')
    await expect(page.getByRole('row', { name: /Search files/ }).locator('kbd')).toHaveText(
      search,
    )
    await expect(page.getByRole('row', { name: /Find in diff/ }).locator('kbd')).toHaveText(
      find,
    )
    await page.keyboard.press('Escape')
    await page.keyboard.press('j')
    await page.keyboard.press('c')
    await expect(page.getByPlaceholder('Leave a review comment')).toHaveAttribute(
      'placeholder',
      `Leave a review comment... (${submit} to submit)`,
    )
  })
}

test('escape in the file search returns focus to the diff', async ({ page }) => {
  const search = page.locator('.file-tree input')
  await page.locator('.file-header').first().waitFor()
  await page.keyboard.press('ControlOrMeta+k')
  await expect(search).toBeFocused()
  await search.pressSequentially('b.txt')
  await page.keyboard.press('Escape')
  await expect(search).not.toBeFocused()
  // Shortcuts reach the diff again instead of typing into the box.
  await page.keyboard.press('n')
  await expect(page.locator('.file-header.focused .file-header-name')).toHaveText('b.txt')
  await expect(search).not.toHaveValue(/n/)
})

// Expanding context hydrates the patch diff in place with full file contents
// and a new cache key. A later re-render of the items list must not reset
// that key, or the worker serves the patch-only highlight for the hydrated
// diff and rendering throws once the file is recycled and drawn again.
test('expanded context survives an unrelated re-render', async ({ page, repo }) => {
  const errors: string[] = []
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  page.on('pageerror', (e) => errors.push(e.message))
  // A tall a.ts above long.ts gives room to scroll long.ts out of the
  // virtualizer's window so its element is recycled.
  const tall = Array.from({ length: 300 }, (_, i) => `const n${i} = ${i}`)
  await repo.write('a.ts', tall.join('\n') + '\n')
  await repo.write('long.ts', LONG_LINES.with(29, '// line 30 changed').join('\n') + '\n')
  await page.reload()

  const card = (file: string) =>
    page.locator('diffs-container').filter({
      has: page.locator('.file-header-name').getByText(file, { exact: true }),
    })
  const focused = (file: string) => card(file).locator('.file-header.focused')
  const long = card('long.ts')
  // Matches on both sides in split mode.
  const line10 = long.getByText('// line 10', { exact: true }).first()
  // n/p move between files: a.ts → b.txt → long.ts. It starts out of the
  // virtualizer's window, so it's only drawn once navigated to.
  await expect(focused('a.ts')).toBeVisible()
  await page.keyboard.press('n')
  await expect(focused('b.txt')).toBeVisible()
  await page.keyboard.press('n')
  await expect(focused('long.ts')).toBeVisible()
  await long.locator('[data-expand-button]:visible').first().click()
  await expect(line10).toBeVisible()

  // Collapsing b.txt re-runs the items memo. Going back to the top of a.ts
  // recycles long.ts's element, and coming back draws it again.
  await page.keyboard.press('p')
  await expect(focused('b.txt')).toBeVisible()
  await page.keyboard.press('e')
  await page.keyboard.press('p')
  await expect(focused('a.ts')).toBeVisible()
  await expect(long).toHaveCount(0)
  await page.keyboard.press('n')
  await expect(focused('b.txt')).toBeVisible()
  await page.keyboard.press('n')
  await expect(focused('long.ts')).toBeVisible()
  await expect(line10).toBeVisible()
  expect(errors).toEqual([])
})

test('cmd/ctrl+f finds across files, clears the sticky header, and expands collapsed matches', async ({
  page,
}) => {
  // Collapse b.txt so a match inside it has to open the file.
  const bHeader = page.locator('.file-header', { hasText: 'b.txt' })
  await bHeader.click()
  await expect(bHeader.locator('.collapse-chevron')).toHaveClass(/collapsed/)

  // Works from the file tree search too, not only when .codeview-root has focus.
  await page.keyboard.press('ControlOrMeta+k')
  await expect(page.locator('.file-tree input')).toBeFocused()
  await page.keyboard.press('ControlOrMeta+f')

  const input = page.locator('[data-search-panel] input[data-search]')
  await expect(input).toBeFocused()

  // The search widget clears the sticky file header instead of floating over it.
  const headerBox = await page.locator('.file-header').first().boundingBox()
  const widgetBox = await page
    .locator('[data-search-panel] [data-editor-widget]')
    .boundingBox()
  expect(headerBox).not.toBeNull()
  expect(widgetBox).not.toBeNull()
  expect(widgetBox!.y).toBeGreaterThanOrEqual(headerBox!.y + headerBox!.height)

  // Typing "world" (in collapsed b.txt) opens b.txt and syncs its header state.
  await input.pressSequentially('world')
  await expect(page.locator('[data-search-panel] [data-matches]')).toHaveText('1/1')
  await expect(bHeader.locator('.collapse-chevron')).not.toHaveClass(/collapsed/)

  // Escape closes the panel and returns focus so diff shortcuts work again.
  await page.keyboard.press('Escape')
  await expect(input).toHaveCount(0)
  // An unrelated controlled re-render (collapsing a.ts) must keep b.txt open.
  await page.locator('.file-header', { hasText: 'a.ts' }).click()
  await expect(bHeader.locator('.collapse-chevron')).not.toHaveClass(/collapsed/)

  // Escape also closes the panel when focus has moved outside .codeview-root.
  await page.keyboard.press('ControlOrMeta+f')
  await expect(input).toBeFocused()
  await page.locator('.progress-bar').click()
  await page.keyboard.press('Escape')
  await expect(input).toHaveCount(0)
})

test('find panel escape order with comments and second cmd/ctrl+f fallthrough', async ({
  page,
}) => {
  const input = page.locator('[data-search-panel] input[data-search]')
  const textarea = page.locator('.comment-form textarea')

  // Open find, then click the diff and open a comment box with j + c.
  await page.keyboard.press('ControlOrMeta+f')
  await expect(input).toBeFocused()
  await input.pressSequentially('hello')
  await page
    .locator('diffs-container [data-line]')
    .first()
    .click({ position: { x: 5, y: 5 } })
  await page.keyboard.press('j')
  await page.keyboard.press('c')
  await expect(textarea).toBeFocused()

  // Escape from the comment box closes the comment box first, leaving find open.
  await page.keyboard.press('Escape')
  await expect(textarea).toHaveCount(0)
  await expect(input).toHaveCount(1)

  // Cmd/Ctrl+F while focus is outside the find input re-focuses and selects it.
  await page.keyboard.press('ControlOrMeta+f')
  await expect(input).toBeFocused()
  await expect
    .poll(() =>
      input.evaluate(
        (el: HTMLInputElement) => (el.selectionEnd ?? 0) - (el.selectionStart ?? 0),
      ),
    )
    .toBe(5)

  // A second Cmd/Ctrl+F while already in the find input closes CodeView's bar
  // and leaves defaultPrevented false so native browser find can open.
  await page.evaluate(() => {
    delete document.documentElement.dataset.secondFindPrevented
    window.addEventListener(
      'keydown',
      (e) => {
        if ((e.key === 'f' || e.key === 'F') && (e.metaKey || e.ctrlKey)) {
          document.documentElement.dataset.secondFindPrevented = String(e.defaultPrevented)
        }
      },
      true,
    )
  })
  await page.keyboard.press('ControlOrMeta+f')
  await expect(input).toHaveCount(0)
  await expect(page.locator('html')).toHaveAttribute('data-second-find-prevented', 'false')
})
