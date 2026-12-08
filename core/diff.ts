/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { DiffArgs, DiffSource, FileHashes } from '../shared/types.ts'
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

/** Matches ANSI SGR codes, as in a patch from `git diff --color` */
// oxlint-disable-next-line no-control-regex -- matches terminal escape sequences
const ANSI = /\x1b\[[0-9;:]*m/g

/**
 * A supplied patch in the form the VCS paths produce: ANSI colors stripped,
 * a `diff --git` header added to each file of plain unified diff output
 * (`diff -u`) so the parsers downstream find it, git's other path prefixes
 * (`c/` and `w/` under diff.mnemonicPrefix, or none under diff.noprefix)
 * replaced with `a/` and `b/`, and jj's renames fixed up.
 * If every line ends in CRLF, as in a patch saved on Windows, CRLF becomes
 * LF. A patch with any bare LF is left alone: git writes its headers with
 * LF, so a CR there is content from a file with CRLF endings.
 * Throws when the result has no files, except for a blank patch, which is
 * an empty diff.
 */
export function normalizePatch(text: string): string {
  const crlf = text.includes('\r\n') && !/(^|[^\r])\n/.test(text)
  const lines = (crlf ? text.replaceAll('\r\n', '\n') : text).replace(ANSI, '').split('\n')
  const out: string[] = []
  // Lines left in the current hunk on each side, so a removed `-- x` and an
  // added `++ y` aren't taken for file headers
  let [oldLeft, newLeft] = [0, 0]
  // Whether a `diff --git`, `--cc`, or `--combined` line came after the last
  // `@@` hunk, so the next `---` and `+++` lines are already under a header.
  // A merge's `@@@` hunks aren't counted above and leave this set, which
  // keeps `---` and `+++` lines in them from being taken for file headers.
  let headed = false
  // How to give the `---` and `+++` paths under the current git header their
  // `a/` and `b/`, or null when they have them
  let prefix: ((path: string, side: string) => string) | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if ((oldLeft > 0 || newLeft > 0) && /^([-+ \\]|$)/.test(line)) {
      if (line[0] !== '+' && line[0] !== '\\') oldLeft--
      if (line[0] !== '-' && line[0] !== '\\') newLeft--
      out.push(line)
      continue
    }
    // Any other line ends the hunk, even one shorter than its header says
    oldLeft = newLeft = 0
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line)
    if (hunk) [oldLeft, newLeft] = [Number(hunk[1] ?? 1), Number(hunk[2] ?? 1)]
    if (line.startsWith('@@ ')) headed = false
    else if (/^diff --(git|cc|combined) /.test(line)) {
      headed = true
      prefix = null
      const fixed = gitHeaderPrefix(line)
      if (fixed) {
        prefix = fixed.prefix
        out.push(fixed.header)
        continue
      }
    }
    const side = headed && prefix && /^(---|\+\+\+) (?!\/dev\/null$)(.*)$/.exec(line)
    if (side && prefix) {
      out.push(`${side[1]} ${prefix(side[2]!, side[1] === '---' ? 'a' : 'b')}`)
      continue
    }
    const next = lines[i + 1]
    if (headed || !line.startsWith('--- ') || !next?.startsWith('+++ ')) {
      out.push(line)
      continue
    }
    // The paths without diff -u's tab and timestamp
    let from = line.slice(4).split('\t')[0]!
    let to = next.slice(4).split('\t')[0]!
    const [added, deleted] = [from === '/dev/null', to === '/dev/null']
    // Without a/ and b/ when each side has its own or is /dev/null.
    // Otherwise `a` or `b` is a real directory.
    if ((added || from.startsWith('a/')) && (deleted || to.startsWith('b/')))
      [from, to] = [from.replace(/^a\//, ''), to.replace(/^b\//, '')]
    // `diff -u old new` and `diff -ru` write their command line before a file
    if (out.at(-1)?.startsWith('diff ')) out.pop()
    out.push(`diff --git a/${added ? to : from} b/${deleted ? from : to}`)
    // As `git diff --no-index` writes them, so the file shows as added or deleted
    if (added) out.push('new file mode 100644')
    if (deleted) out.push('deleted file mode 100644')
    out.push(
      added ? '--- /dev/null' : `--- a/${from}`,
      deleted ? '+++ /dev/null' : `+++ b/${to}`,
    )
    i++
  }
  const patch = normalizeJjRenames(out.join('\n'))
  if (text.trim() && !/^diff --(git|cc|combined) /m.test(patch))
    throw new Error('Not a unified diff: it has no file headers')
  return patch
}

/**
 * A `diff --git` line whose paths don't have `a/` and `b/`, rewritten to have
 * them, and what does the same for the `---` and `+++` paths under it. Null
 * for a line that has them, a quoted one, and one with no prefixes whose two
 * paths differ, which can't be told apart.
 */
function gitHeaderPrefix(
  line: string,
): { header: string; prefix: (path: string, side: string) => string } | null {
  const rest = line.startsWith('diff --git ') ? line.slice(11) : null
  if (rest === null || rest.includes('"') || /^a\/.* b\//.test(rest)) return null
  const [from, to] = diffGitPaths(rest)
  const header = `diff --git a/${from} b/${to}`
  if (/^[ciow12]\/.* [ciow12]\//.test(rest))
    return { header, prefix: (path, side) => path.replace(/^[ciow12]\//, `${side}/`) }
  if (rest !== `${from} ${to}` || from !== to) return null
  return { header, prefix: (path, side) => `${side}/${path}` }
}

/** Run the diff in `cwd`, the repo it's of, or read the patch */
export async function getDiff(
  src: DiffSource,
  cwd: string,
): Promise<{ patch: string; fileHashes: FileHashes }> {
  if (src.vcs === null) {
    const patch = normalizePatch(await src.read())
    return { patch, fileHashes: extractFileHashes(patch) }
  }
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
