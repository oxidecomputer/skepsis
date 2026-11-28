/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Renders images via the kitty graphics protocol using Unicode placeholders. Each PNG is
// transmitted once as the file itself (the terminal decodes and scales it) with a virtual cell
// placement. The terminal displays it wherever its placeholder cells appear in the grid. Images
// scroll, clip, and get overwritten like ordinary text. Imported lazily on first use.
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Grid } from './grid.ts'
import type { FileDiff } from './patch.ts'
import { blob, readRegular, repoRoot } from './wholeFile.ts'

/** The first of kitty's row and column diacritics (gen/rowcolumn-diacritics.txt). */
const DIACRITICS = [
  0x0305, 0x030d, 0x030e, 0x0310, 0x0312, 0x033d, 0x033e, 0x033f, 0x0346, 0x034a, 0x034b,
  0x034c, 0x0350, 0x0351, 0x0352, 0x0357, 0x035b, 0x0363, 0x0364, 0x0365, 0x0366, 0x0367,
  0x0368, 0x0369, 0x036a, 0x036b, 0x036c, 0x036d, 0x036e, 0x036f, 0x0483, 0x0484, 0x0485,
  0x0486, 0x0487, 0x0592, 0x0593, 0x0594, 0x0595, 0x0597, 0x0598, 0x0599, 0x059c, 0x059d,
  0x059e, 0x059f, 0x05a0, 0x05a1, 0x05a8, 0x05a9, 0x05ab, 0x05ac, 0x05af, 0x05c4, 0x0610,
  0x0611, 0x0612, 0x0613, 0x0614, 0x0615, 0x0616, 0x0617, 0x0657, 0x0658, 0x0659, 0x065a,
  0x065b, 0x065d, 0x065e, 0x06d6, 0x06d7, 0x06d8, 0x06d9, 0x06da, 0x06db, 0x06dc, 0x06df,
  0x06e0, 0x06e1, 0x06e2, 0x06e4, 0x06e7, 0x06e8, 0x06eb, 0x06ec, 0x0730, 0x0732, 0x0733,
  0x0735, 0x0736, 0x073a, 0x073d, 0x073f, 0x0740, 0x0741, 0x0743, 0x0745, 0x0747, 0x0749,
  0x074a, 0x07eb, 0x07ec, 0x07ed, 0x07ee, 0x07ef, 0x07f0, 0x07f1, 0x07f3, 0x0816, 0x0817,
  0x0818, 0x0819, 0x081b, 0x081c, 0x081d, 0x081e, 0x081f, 0x0820, 0x0821, 0x0822,
].map((c) => String.fromCodePoint(c))
export const MAX_CELLS = DIACRITICS.length

export interface Picture {
  name: string
  data: Uint8Array
  /** Pixel dimensions parsed from the PNG IHDR header, or undefined for non-PNG files. */
  px?: [number, number]
}

export function picture(name: string, data: Uint8Array): Picture {
  const png =
    data.length > 24 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength)
  return { name, data, px: png ? [dv.getUint32(16), dv.getUint32(20)] : undefined }
}

const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)

export function readPicture(path: string): Picture | undefined {
  const data = readRegular(path)
  return data && picture(nameOf(path), data)
}

/** Computes cell dimensions `[cols, rows]` at native size, or scaled down to fit `maxW` ×
 * `maxH`. */
export function cellsFor(
  px: [number, number],
  cell: [number, number],
  maxW: number,
  maxH: number,
): [number, number] {
  const scale = Math.min(1, (maxW * cell[0]) / px[0], (maxH * cell[1]) / px[1])
  const fit = (n: number, c: number) =>
    Math.max(1, Math.min(MAX_CELLS, Math.round((n * scale) / c)))
  return [fit(px[0], cell[0]), fit(px[1], cell[1])]
}

/** Formats a fallback summary line when an image cannot be rendered inline. */
export function describe(p: Picture): string {
  const kb =
    p.data.length < 1024
      ? `${p.data.length} bytes`
      : `${Math.round(p.data.length / 1024)} KB`
  return `▣ ${p.name}, ${p.px ? `${p.px[0]}×${p.px[1]} px, ` : ''}${kb}`
}

const digests = new WeakMap<Uint8Array, string>()
/** Returns a cached SHA-1 hex digest of `data`. */
function digest(data: Uint8Array): string {
  let d = digests.get(data)
  if (!d) digests.set(data, (d = createHash('sha1').update(data).digest('hex')))
  return d
}

/** Tracks kitty graphics image IDs by content digest and cell size, and buffers pending uploads. */
export class Images {
  #ids = new Map<string, number>()
  /** Pending kitty graphics upload escapes to emit before the next frame. */
  out = ''

  /** Returns the kitty image ID for `p` at `cols` × `rows`, queuing its upload if new. */
  place(p: Picture, cols: number, rows: number): number {
    const key = `${digest(p.data)} ${cols}x${rows}`
    let id = this.#ids.get(key)
    if (id) return id
    id = this.#ids.size + 1
    this.#ids.set(key, id)
    const b64 = Buffer.from(p.data).toString('base64')
    for (let i = 0; i < b64.length; i += 4096) {
      const head = i === 0 ? `a=T,f=100,t=d,i=${id},U=1,c=${cols},r=${rows},q=2,` : ''
      this.out += `\x1b_G${head}m=${i + 4096 < b64.length ? 1 : 0};${b64.slice(i, i + 4096)}\x1b\\`
    }
    return id
  }

  /** Writes Unicode placeholder cells for rows `from`..`to` of image `id` at (x, y) on `bg`, which
   * shows through transparent pixels. */
  draw(
    grid: Grid,
    id: number,
    x: number,
    y: number,
    cols: number,
    from: number,
    to: number,
    bg: number,
  ) {
    const style = { fg: id, bg }
    for (let r = from; r < to; r++)
      for (let c = 0; c < cols; c++)
        grid.set(x + c, y + r - from, `\u{10EEEE}${DIACRITICS[r]}${DIACRITICS[c]}`, style)
  }

  /** Returns escape sequences to delete all uploaded images and free their data. */
  clear(): string {
    return [...this.#ids.values()].map((id) => `\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`).join('')
  }
}

/** Loads the old version of an image from `$SKEPSIS_OLD_ROOT/<path>` or its `oldBlob` in the
 * repository at `cwd`. */
export async function oldPicture(f: FileDiff, cwd: string): Promise<Picture | undefined> {
  const root = process.env['SKEPSIS_OLD_ROOT']
  if (root && existsSync(join(root, f.path))) return readPicture(join(root, f.path))
  const data = await blob(f.oldBlob, cwd)
  return data && picture(nameOf(f.path), data)
}

/** Loads the new version of an image from its `newBlob` in the repository, or, where the repository
 * has none (as for a git working tree), from the file on disk. */
export async function newPicture(f: FileDiff, cwd: string): Promise<Picture | undefined> {
  const data = (await blob(f.newBlob, cwd)) ?? readRegular(join(repoRoot(cwd), f.path))
  return data && picture(nameOf(f.path), data)
}
