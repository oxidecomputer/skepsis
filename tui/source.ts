/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Infers the diff command that produced a piped patch so refresh (`r`) and polling can re-run it.
// Reads the parent process's command line and parses it using jjr's rules (src/source.rs in jjr),
// then passes the flags to core/diffSource.ts. Supports jj `diff`, `show`, and `interdiff` when no
// option alters patch formatting.
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { buildDiffSource } from '../core/diffSource.ts'
import type { DiffArgs } from '../shared/types.ts'

/** jj options that take a value in the next argument (from jjr). */
const VALUED = new Set([
  '-r',
  '--revisions',
  '--revision',
  '-f',
  '--from',
  '-t',
  '--to',
  '-T',
  '--template',
  '--context',
  '--tool',
  '-R',
  '--repository',
  '--at-op',
  '--at-operation',
  '--color',
  '--config',
  '--config-file',
])
const REVISIONS = ['-r', '--revisions', '--revision']
/** jj options that preserve the same patch format skepsis produces on re-run. Any other option
 * (such as `--stat`, `--context`, or `-R`) prevents re-running, as it does for jjr with some. */
const SAME = new Set([
  ...REVISIONS,
  '-f',
  '--from',
  '-t',
  '--to',
  '--git',
  '--color',
  '--no-pager',
  '--config',
  // jj show's header, which a run of the diff leaves out anyway
  '-T',
  '--template',
])

/** `--config` keys that do not affect patch output and can be omitted on re-run. */
const SAFE_CONFIG = new Set(['ui.pager', 'ui.color', 'ui.paginate'])

/** Translates a parent `jj` argv into skepsis diff flags if skepsis can reproduce the same
 * patch. */
export function jjFlags(
  argv: string[],
):
  | { revisions?: string; from?: string; to?: string; interdiff: boolean; files: string[] }
  | undefined {
  if (basename(argv[0] ?? '') !== 'jj') return undefined
  const options: [string, string][] = []
  const words: string[] = []
  let rest: string[] = []
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') {
      rest = argv.slice(i + 1)
      break
    }
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1
    const short = !arg.startsWith('--') && arg.length > 2 && VALUED.has(arg.slice(0, 2))
    if (!arg.startsWith('-') || arg === '-') words.push(arg)
    else if (eq > 0) options.push([arg.slice(0, eq), arg.slice(eq + 1)])
    else if (short) options.push([arg.slice(0, 2), arg.slice(2)])
    else if (VALUED.has(arg)) options.push([arg, argv[++i] ?? ''])
    else options.push([arg, ''])
  }
  const [subcommand, ...positional] = words
  if (!['diff', 'show', 'interdiff'].includes(subcommand!)) return undefined
  if (
    options.some(
      ([name, value]) =>
        !SAME.has(name) ||
        (name === '--config' && !SAFE_CONFIG.has(value.split('=', 1)[0]!.trim())),
    )
  )
    return undefined
  const values = (...names: string[]) =>
    options.filter(([name]) => names.includes(name)).map(([, value]) => value)
  // `jj show` takes its revision as an argument or with -r, @ where none is given.
  if (subcommand === 'show') {
    const revisions = [...values(...REVISIONS), ...positional]
    return revisions.length > 1
      ? undefined
      : { revisions: revisions[0] ?? '@', interdiff: false, files: rest }
  }
  const [revisions, from, to] = [
    values(...REVISIONS),
    values('-f', '--from'),
    values('-t', '--to'),
  ]
  // Reject repeated range flags (matching jjr).
  if (revisions.length > 1 || from.length > 1 || to.length > 1) return undefined
  return {
    // Plain `jj diff` defaults to `@`, whereas skepsis defaults to the branch range.
    revisions:
      revisions[0] ?? (from[0] || to[0] || subcommand === 'interdiff' ? undefined : '@'),
    from: from[0],
    to: to[0],
    interdiff: subcommand === 'interdiff',
    files: [...positional, ...rest],
  }
}

/** Reads the argv of process `pid` from /proc on Linux, or via sysctl through node:ffi on macOS
 * (Node 26+, matching jjr). */
export function commandLine(pid: number): string[] | undefined {
  try {
    if (process.platform === 'linux') {
      const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')
      return args.at(-1) === '' ? args.slice(0, -1) : undefined
    }
    if (process.platform === 'darwin') return macCommandLine(pid)
  } catch {
    // not ours to read, or gone
  }
  return undefined
}

interface Ffi {
  dlopen(
    path: null,
    fns: Record<string, { arguments: string[]; return: string }>,
  ): { functions: Record<string, (...args: unknown[]) => number> }
}

function macCommandLine(pid: number): string[] | undefined {
  // node:ffi warns that it is experimental, which would be written over the screen.
  const warn = process.emitWarning
  process.emitWarning = () => {}
  let sysctl
  try {
    const ffi = process.getBuiltinModule('node:ffi') as Ffi | undefined
    sysctl = ffi?.dlopen(null, {
      sysctl: {
        arguments: ['buffer', 'uint32', 'buffer', 'buffer', 'pointer', 'uint64'],
        return: 'int32',
      },
    }).functions['sysctl']
  } finally {
    process.emitWarning = warn
  }
  if (!sysctl) return undefined
  const call = (mib: number[], buffer: Buffer) => {
    const name = Buffer.alloc(4 * mib.length)
    mib.forEach((v, i) => name.writeInt32LE(v, 4 * i))
    const size = Buffer.alloc(8)
    size.writeBigUInt64LE(BigInt(buffer.length))
    return sysctl(name, mib.length, buffer, size, 0n, 0n) === 0
      ? Number(size.readBigUInt64LE())
      : undefined
  }
  const [CTL_KERN, KERN_ARGMAX, KERN_PROCARGS2] = [1, 8, 49]
  const max = Buffer.alloc(4)
  if (call([CTL_KERN, KERN_ARGMAX], max) === undefined) return undefined
  const buffer = Buffer.alloc(max.readInt32LE())
  const size = call([CTL_KERN, KERN_PROCARGS2, pid], buffer)
  if (size === undefined || size < 4) return undefined
  // KERN_PROCARGS2 layout: int32 argc, exec path, NUL padding, NUL-terminated argv, then envp.
  const argc = buffer.readInt32LE(0)
  let at = buffer.indexOf(0, 4)
  while (at >= 0 && at < size && buffer[at] === 0) at++
  const args: string[] = []
  while (args.length < argc && at >= 0 && at < size) {
    const end = buffer.indexOf(0, at)
    if (end < 0 || end >= size) return undefined
    args.push(buffer.toString('utf8', at, end))
    at = end + 1
  }
  return args.length === argc ? args : undefined
}

/** Infers a runnable DiffArgs in `cwd` from the parent process's command line, if supported. */
export function parentDiff(cwd: string): DiffArgs | undefined {
  const argv = commandLine(process.ppid)
  const flags = argv && jjFlags(argv)
  if (!flags) return undefined
  try {
    return buildDiffSource({ cwd, vcs: 'jj', ...flags })
  } catch {
    return undefined
  }
}
