/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Scrollable Markdown preview panel for the current file (new side, or old side for deleted files).
// Loads content from the git blob, falling back to disk for working-tree files and then to the hunk
// lines. Layout is handled by markdown.ts and images by images.ts. Imported lazily on first use.
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Grid, Rect } from './grid.ts'
import { colorize, langOf, load } from './highlight.ts'
import { cellsFor, describe, readPicture, type Images, type Picture } from './images.ts'
import { layout, type DocLine } from './markdown.ts'
import type { Patch } from './patch.ts'
import { colors, style, theme } from './theme.ts'
import { blob, readRegular, repoRoot } from './wholeFile.ts'

export const isMarkdown = (path: string) => /\.(md|markdown|mdx)$/i.test(path)

export class Preview {
  file = -1
  #patch?: Patch
  text = ''
  /** Directory of the previewed file, used to resolve relative links and images. */
  dir: string
  top = 0
  lines: DocLine[] = []
  /** Cache key capturing width, cell size, graphics support, and theme for `lines`. */
  #laid = ''
  #pictures: Picture[] = []
  images: Images
  #cwd: string

  constructor(images: Images, cwd = process.cwd()) {
    this.images = images
    this.#cwd = this.dir = cwd
  }

  /** Loads file `fi` of `patch` and any lexers required by its fenced code blocks. */
  async show(patch: Patch, fi: number) {
    if (fi === this.file && patch === this.#patch) return
    ;[this.file, this.#patch, this.top] = [fi, patch, 0]
    const f = patch.files[fi]
    if (!f || !isMarkdown(f.path))
      return this.#show(
        `${f ? `*${f.path} is not a Markdown file.*\n\n` : ''}Put the cursor on a Markdown file to preview it. On an image file, m shows its old and new versions.`,
      )
    const path = join(repoRoot(this.#cwd), f.path)
    // For deleted files, preview the old version from oldBlob or removed hunk lines.
    const old = f.deleted
    const data = old
      ? await blob(f.oldBlob, this.#cwd)
      : ((await blob(f.newBlob, this.#cwd)) ?? readRegular(path))
    const shown = old ? 'del' : 'add'
    const text =
      (old ? `*${f.path} was deleted. This is its last version.*\n\n` : '') +
      (data?.toString('utf8') ??
        f.hunks
          .map((h) =>
            patch.hunks[h]!.lines.filter((l) => l.kind === 'ctx' || l.kind === shown)
              .map((l) => l.text)
              .join('\n'),
          )
          .join('\n\n'))
    await load([...text.matchAll(/^\s*```+\s*([\w+-]+)/gm)].map((m) => langOf(`x.${m[1]}`)))
    if (this.file !== fi || this.#patch !== patch) return
    this.dir = dirname(path)
    this.#show(text)
  }

  #show(text: string) {
    this.text = text
    this.#laid = ''
  }

  /** Re-lays out `text` when width, cell size, graphics capability, or theme changed. */
  layOut(width: number, cell: [number, number] | undefined, graphics: boolean) {
    const key = `${width} ${cell} ${graphics} ${theme}`
    if (key === this.#laid) return
    this.#laid = key
    this.#pictures = []
    this.lines = layout(this.text, width, {
      code: colorize,
      link: (href) =>
        /^[a-z][\w+.-]*:/i.test(href) ? href : pathToFileURL(resolve(this.dir, href)).href,
      image: (src, alt) => {
        const pic = /^[a-z]+:/i.test(src)
          ? undefined
          : readPicture(isAbsolute(src) ? src : resolve(this.dir, decodeURIComponent(src)))
        if (!pic) return `▣ ${alt || src} (not found)`
        if (!graphics || !cell || !pic.px) return describe(pic)
        const [cols, rows] = cellsFor(pic.px, cell, width, 24)
        this.#pictures.push(pic)
        return { key: this.#pictures.length - 1, cols, rows }
      },
    })
    this.scroll(0)
  }

  scroll(n: number, height = this.#height) {
    this.top = Math.max(0, Math.min(this.lines.length - height, this.top + n))
  }
  #height = 1

  /** Handles scroll navigation keys and returns whether `k` was one. */
  key(k: string): boolean {
    const page = this.#height
    const n = {
      j: 1,
      k: -1,
      down: 1,
      up: -1,
      d: page >> 1,
      u: -(page >> 1),
      space: page,
      pagedown: page,
      pageup: -page,
      g: -Infinity,
      home: -Infinity,
      G: Infinity,
      end: Infinity,
    }[k]
    if (n === undefined) return false
    this.scroll(Number.isFinite(n) ? n : n > 0 ? this.lines.length : -this.lines.length)
    return true
  }

  /** Whether line y of the panel continues the line above it. */
  continues(y: number): boolean {
    return !!this.lines[this.top + y]?.soft
  }

  draw(grid: Grid, r: Rect) {
    this.#height = r.h
    this.scroll(0)
    for (let y = 0; y < r.h; y++) {
      const line = this.lines[this.top + y]
      grid.fill(
        // oxlint-disable-next-line no-array-fill-with-reference-type -- Grid#fill, not Array#fill
        { x: r.x, y: r.y + y, w: r.w, h: 1 },
        style(colors.fg, line?.bg ?? colors.bg),
      )
      if (!line) continue
      let x = r.x
      for (const run of line.runs)
        x = grid.print(x, r.y + y, run.text, run.style, r.x + r.w)
      const img = line.image
      if (img) {
        const pic = this.#pictures[img.key]!
        const rows = this.lines.filter((l) => l.image?.key === img.key).length
        this.images.draw(
          grid,
          this.images.place(pic, img.cols, rows),
          x,
          r.y + y,
          Math.min(img.cols, r.x + r.w - x),
          img.row,
          img.row + 1,
          colors.bg,
        )
      }
    }
  }
}
