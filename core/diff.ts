/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { DiffArgs, FileHashes } from '../shared/types.ts'
import { diffGitPaths, unquote } from './gitPaths.ts'

function run(
  cmd: string,
  args: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { cwd })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    proc.stdout.on('data', (d) => stdout.push(d))
    proc.stderr.on('data', (d) => stderr.push(d))
    proc.on('error', reject)
    proc.on('close', (code) =>
      resolve({
        stdout: Buffer.concat(stdout).toString(),
        stderr: Buffer.concat(stderr).toString(),
        code: code ?? 1,
      }),
    )
  })
}

/*
 * Force canonical `a/`…`b/` path prefixes in the git-format diff, overriding
 * any user config. Both parsers downstream (@pierre/diffs on the client and
 * extractFileHashes below) only understand `a/`/`b/` headers; git's
 * diff.mnemonicPrefix (c/ i/ w/ o/) or diff.srcPrefix/dstPrefix/noPrefix would
 * otherwise yield unparseable headers, blank file names, and a duplicate-id
 * crash in CodeView. These are passed as one-shot -c/--config flags so the
 * user's own config is untouched.
 */
const GIT_PREFIX_OVERRIDE = [
  '-c',
  'diff.mnemonicPrefix=false',
  '-c',
  'diff.noprefix=false',
  '-c',
  'diff.srcPrefix=a/',
  '-c',
  'diff.dstPrefix=b/',
]
/*
 * The same parsers need a plain patch of the stored content. An external diff
 * driver (.gitattributes diff=<driver> with diff.<driver>.command) replaces a
 * file's block with arbitrary output, often without a trailing newline, which
 * glues the next file's header onto it. A textconv driver numbers lines in
 * the converted text, but hunk expansion and comments use the raw blob.
 * color.diff=always adds escape codes even when piped.
 */
const GIT_PLAIN_PATCH = ['--no-ext-diff', '--no-textconv', '--no-color']
const JJ_PREFIX_OVERRIDE = ['--config', 'diff.git.show-path-prefix=true']
/* jj's --git already bypasses diff tools, but ui.color=always colors piped output. */
const JJ_NO_COLOR = ['--color=never']

/** `interdiff` or `diff`, the subcommand that produces the patch */
export function subcommand(src: DiffArgs): string {
  return src.interdiff ? 'interdiff' : 'diff'
}

export function diffCommand(src: DiffArgs): { cmd: string; args: string[] } {
  const fileArgs = src.files.length > 0 ? ['--', ...src.files] : []
  if (src.vcs === 'jj') {
    return {
      cmd: 'jj',
      args: [
        ...JJ_PREFIX_OVERRIDE,
        ...JJ_NO_COLOR,
        subcommand(src),
        ...src.args,
        '--git',
        ...fileArgs,
      ],
    }
  } else {
    return {
      cmd: 'git',
      args: [...GIT_PREFIX_OVERRIDE, 'diff', ...GIT_PLAIN_PATCH, ...src.args, ...fileArgs],
    }
  }
}

/**
 * jj's git-format diff writes "rename from/to" without git's "similarity
 * index" line, and @pierre/diffs only treats a git diff block as a rename
 * when it has one. Otherwise the rename parses as a plain change to the new
 * path and loses the old name. Insert the line before "rename from". jj
 * doesn't compute similarity, and the parser only distinguishes 100% (pure
 * rename) from anything else, so a block with an index line (content
 * changed) gets an arbitrary 50%.
 */
export function normalizeJjRenames(patch: string): string {
  const lines = patch.split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (line.startsWith('rename from ') && !out.at(-1)?.startsWith('similarity index ')) {
      let contentChanged = false
      // Extended header lines run until the --- line, a hunk, or the next file.
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j]!
        if (
          next.startsWith('diff --git ') ||
          next.startsWith('--- ') ||
          next.startsWith('@@')
        ) {
          break
        }
        if (next.startsWith('index ')) contentChanged = true
      }
      out.push(`similarity index ${contentChanged ? 50 : 100}%`)
    }
    out.push(line)
  }
  return out.join('\n')
}

/** Run the diff in `cwd`, the repo it's of */
export async function getDiff(
  src: DiffArgs,
  cwd: string,
): Promise<{ patch: string; fileHashes: FileHashes }> {
  const { cmd, args } = diffCommand(src)
  const { stdout, stderr, code } = await run(cmd, args, cwd)
  if (code !== 0) {
    throw new Error(`${cmd} ${subcommand(src)} failed (exit ${code}): ${stderr}`)
  }
  const patch = src.vcs === 'jj' ? normalizeJjRenames(stdout) : stdout
  return { patch, fileHashes: extractFileHashes(patch, src.interdiff) }
}

/** The paths in a diff, including the old names of renames */
export function diffPaths(diff: { patch: string; fileHashes: FileHashes }): Set<string> {
  const renamedFrom = [...diff.patch.matchAll(/^rename from (.+)$/gm)].map((m) =>
    unquote(m[1]!),
  )
  return new Set([...Object.keys(diff.fileHashes), ...renamedFrom])
}

/** The files in a diff, each with its old name if it was renamed */
export function diffFileList(diff: {
  patch: string
  fileHashes: FileHashes
}): { path: string; oldPath: string | null }[] {
  const oldPaths = new Map(
    [...diff.patch.matchAll(/^rename from (.+)\nrename to (.+)$/gm)].map((m) => [
      unquote(m[2]!),
      unquote(m[1]!),
    ]),
  )
  return Object.keys(diff.fileHashes).map((path) => ({
    path,
    oldPath: oldPaths.get(path) ?? null,
  }))
}

/** A short content hash of the whole patch, so the page can ask whether the
 *  diff changed without fetching it. */
export function patchHash(patch: string): string {
  return createHash('sha1').update(patch).digest('hex').slice(0, 12)
}

/**
 * Extract newObjectId per file from the git diff's index lines.
 * Format: "diff --git a/<path> b/<path>" followed by "index <old>..<new> <mode>".
 * The a//b/ prefixes are guaranteed by GIT_PREFIX_OVERRIDE / JJ_PREFIX_OVERRIDE
 * regardless of the user's diff config, and must match the names @pierre/diffs
 * parses on the client so viewed-state keys line up. Quoted paths are unquoted.
 * Renamed files use the path from their `rename to` line.
 *
 * Pure renames and mode-only changes have no index line, so they get a hash
 * of their extended header lines instead. That changes when the rename or
 * mode does, and a content change adds an index line, so viewed state still
 * resets whenever there is something new to look at.
 *
 * An interdiff hashes each file's whole block instead. It shows only how the
 * change to a file changed, so keying on the new blob would mark the file
 * viewed in the commit's own diff too, where most of it is unseen.
 */
export function extractFileHashes(patch: string, interdiff = false): FileHashes {
  const hashes: FileHashes = {}
  let currentFile: string | null = null
  let block: string[] = []

  const hashBlock = () => {
    if (currentFile == null) return
    hashes[currentFile] = createHash('sha1')
      .update(block.join('\n'))
      .digest('hex')
      .slice(0, 12)
  }

  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      hashBlock()
      currentFile = diffGitPaths(line.slice(11))[1]
      block = [line]
      continue
    }
    if (currentFile == null) continue
    if (line.startsWith('rename to ')) currentFile = unquote(line.slice(10))
    if (line.startsWith('index ') && !interdiff) {
      const indexMatch = line.match(/^index [0-9a-f]+\.\.([0-9a-f]+)/)
      if (indexMatch) {
        hashes[currentFile] = indexMatch[1]!
      }
      currentFile = null
    } else {
      block.push(line)
    }
  }
  hashBlock()

  return hashes
}
