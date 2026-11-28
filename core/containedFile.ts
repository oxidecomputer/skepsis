/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { constants } from 'node:fs'
import { type FileHandle, lstat, open, readlink, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export async function withContainedFile<T>(
  root: string,
  file: string,
  mode: 'read' | 'edit',
  action: (file: FileHandle) => Promise<T>,
): Promise<T> {
  const base = await realpath(root)
  const check = (path: string) => {
    const rel = relative(base, path)
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel))
      throw new Error(`Path escapes repository root: ${file}`)
  }
  const candidate = resolve(base, file)
  check(candidate)
  if ((await lstat(candidate)).isSymbolicLink())
    throw new Error(`Cannot open symlink: ${file}`)
  const path = join(await realpath(dirname(candidate)), basename(candidate))
  check(path)
  // With Darwin's O_NOFOLLOW_ANY, open fails if any path component is a symlink.
  const noFollow = process.platform === 'darwin' ? 0x20000000 : (constants.O_NOFOLLOW ?? 0)
  const fh = await open(
    path,
    (mode === 'edit' ? constants.O_RDWR : constants.O_RDONLY) |
      noFollow |
      (constants.O_NONBLOCK ?? 0),
  )
  try {
    const opened = await fh.stat({ bigint: true })
    if (!opened.isFile()) throw new Error(`Cannot open non-regular file: ${file}`)
    if (process.platform === 'linux') check(await readlink(`/proc/self/fd/${fh.fd}`))
    else if (process.platform !== 'darwin') {
      const canonical = await realpath(candidate)
      check(canonical)
      const named = await stat(canonical, { bigint: true })
      if (opened.dev !== named.dev || opened.ino !== named.ino)
        throw new Error(`File changed: ${file}`)
    }
    return await action(fh)
  } finally {
    await fh.close()
  }
}
