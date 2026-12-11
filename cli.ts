#!/usr/bin/env node
/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { spawn } from 'child_process'
import { existsSync, readFile } from 'node:fs'
import { dirname, join } from 'node:path'
import { isatty } from 'node:tty'
import { promisify } from 'node:util'
import { Command, InvalidArgumentError, Option } from '@commander-js/extra-typings'
import { buildDiffSource, detectVcs } from './core/diffSource.ts'
import { editCommand, urlOpenCommand } from './core/openCommand.ts'
import {
  DEFAULT_SPLIT_MODE,
  DEFAULT_TAB_SIZE,
  LOOPBACK,
  SPLIT_MODES,
} from './shared/types.ts'
import type { DiffSource, PatchSource } from './shared/types.ts'

function parsePort(value: string): number {
  const port = /^\d+$/.test(value) ? Number(value) : NaN
  // 0 asks for a free port, the same as leaving the flag out
  if (!(port >= 0 && port <= 65535)) {
    throw new InvalidArgumentError('port must be an integer between 0 and 65535')
  }
  return port
}

function parseTabSize(value: string): number {
  const size = /^\d+$/.test(value) ? Number(value) : NaN
  // The top end is only there to catch typos
  if (!(size >= 1 && size <= 16)) {
    throw new InvalidArgumentError('tab size must be an integer between 1 and 16')
  }
  return size
}

// Each SKEPSIS_ variable stands in for a flag (see .env() below). An empty
// one counts as unset.
for (const [name, value] of Object.entries(process.env)) {
  if (name.startsWith('SKEPSIS_') && value === '') delete process.env[name]
}

const program = new Command()
  .name('skepsis')
  .description('Local diff review UI (auto-detects jj or git)')
  .option('-r, --revisions <revsets>', 'Show changes in these revisions')
  .option('-f, --from <rev>', 'Show changes from this revision')
  .option('-t, --to <rev>', 'Show changes to this revision')
  .option(
    '--interdiff',
    'Show how the change in --to differs from the change in --from (jj only)',
  )
  .option('--git', 'force git mode (skip jj detection)')
  .option('--patch <file>', 'show this patch instead of running jj or git (- for stdin)')
  .option(
    '--tui',
    'review in the terminal instead of the browser, as a pager with the patch on stdin or running the diff itself',
  )
  .option('--dev', 'run with Vite dev server for development')
  .option('--host <address>', 'address to bind the HTTP server to', 'localhost')
  .option('-p, --port <number>', 'port for the browser UI (default: a free one)', parsePort)
  .option('--no-open', "don't open a browser")
  .addOption(
    new Option(
      '--open-cmd <command>',
      'shell command that opens the page (URL passed as $1, or appended if $1 is omitted)',
    )
      .env('SKEPSIS_OPEN')
      .default('', 'the system opener'),
  )
  .option('--no-poll', "don't check for changes to the diff while it's shown")
  .addOption(
    new Option('--tab-size <columns>', 'tab width in columns')
      .env('SKEPSIS_TAB_SIZE')
      .argParser(parseTabSize)
      .default(DEFAULT_TAB_SIZE),
  )
  .addOption(
    new Option(
      '--split-mode <mode>',
      'how the page lays out the diff when it opens (responsive: split on wide windows)',
    )
      .env('SKEPSIS_SPLIT_MODE')
      .choices(SPLIT_MODES)
      .default(DEFAULT_SPLIT_MODE),
  )
  .addOption(
    new Option(
      '--send <command>',
      'add a Send button that pipes the comment to this shell command',
    ).env('SKEPSIS_SEND'),
  )
  .addOption(
    new Option(
      '--edit-cmd <command>',
      'shell command that o in the TUI runs to edit a file',
    )
      .env('SKEPSIS_EDIT')
      .default('', '$VISUAL or $EDITOR, else vi'),
  )
  .addOption(
    new Option(
      '--raw-comments',
      'with --tui, show <review> comments as they are in the file (C toggles)',
    ).env('SKEPSIS_RAW_COMMENTS'),
  )
  .argument('[files...]', 'Limit diff to these paths (passed through to jj/git)')
  .addHelpText(
    'after',
    '\nWith --tui and stdin not a terminal, as when jj or git runs it as its pager\n' +
      '(`jj diff --git | skepsis --tui`), skepsis shows the patch on stdin. With a\n' +
      'range flag, --git, or paths, or with stdin a terminal, it runs the diff itself.\n' +
      '\n--patch takes a unified diff, from `git diff`, `jj diff --git`, or `diff -u`.\n' +
      'skepsis reads a file again when it checks for changes. It reads stdin once.\n' +
      'Inline comments and line expansion are off for a patch.\n' +
      '\nOnce the server is listening, it prints one line to stdout,\n' +
      '`skepsis on <url> (<diff command>)`, for scripts that start it in the\n' +
      'background with --no-open. The URL ends in a per-run #token= the page\n' +
      'needs, so open it whole.\n\n' +
      'With --send, the comment box sends to `sh -c <command>`, run in this\n' +
      'directory, with the comment as one JSON object on stdin (its `prompt`\n' +
      'field has it all as plain text). Exit 0 means delivered; anything else,\n' +
      'or taking over 10 s, is an error, and stderr is shown.\n' +
      'See the README for the fields and recipes.\n\n' +
      'With --tui, when the diff ends at the working copy, o runs the --edit-cmd\n' +
      'command in the terminal as `sh -c <command> sh <path> <line>`, so $1 is the\n' +
      'absolute path of the file at the cursor and $2 is the line (if $1 is omitted,\n' +
      '`+"$2" "$1"` is appended). skepsis waits for it to exit, then runs the diff\n' +
      'again.',
  )
  .parse()

const opts = program.opts()

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

const hostname = opts.host
// An empty --open-cmd means the system opener, and an empty --edit-cmd the
// user's editor. An empty --send turns sending off.
const openCmd = opts.openCmd || null
const editCmd = editCommand(opts.editCmd || null)
const send = opts.send || null
const cwd = process.cwd()
const files = program.processedArgs[0]

function resolveDiffSource(): DiffSource {
  if (opts.patch !== undefined) {
    const given = [
      opts.revisions && '-r',
      opts.from && '-f',
      opts.to && '-t',
      opts.interdiff && '--interdiff',
      opts.git && '--git',
      files.length > 0 && 'paths',
    ].filter(Boolean)
    if (given.length) fail(`--patch can't be combined with ${given.join(', ')}`)
    // The TUI has the terminal in raw mode, where no key ends the input.
    if (opts.patch === '-' && isatty(0))
      fail('--patch - reads the patch on stdin, which is a terminal. Pipe a patch in.')
    return patchSource(opts.patch)
  }
  try {
    return buildDiffSource({
      cwd,
      vcs: opts.git ? 'git' : detectVcs(cwd),
      revisions: opts.revisions,
      from: opts.from,
      to: opts.to,
      interdiff: opts.interdiff,
      files,
    })
  } catch (err) {
    fail((err as Error).message)
  }
}

const readText = promisify(readFile)

/** The patch in `file`, read again each time, or on stdin for `-`, read once
 *  when it's first needed */
function patchSource(file: string): PatchSource {
  if (file !== '-') return { vcs: null, label: file, read: () => readText(file, 'utf8') }
  let text: Promise<string> | undefined
  // Read asynchronously so the TUI handles ctrl-c on /dev/tty while waiting.
  return {
    vcs: null,
    label: 'stdin',
    once: true,
    read: () => (text ??= readText(0, 'utf8')),
  }
}

/** The flags in `flags` given on the command line. Each mode rejects the other
 *  mode's command-line flags and ignores its environment variables. */
const fromCli = (flags: Partial<Record<keyof typeof opts, string>>) =>
  Object.entries(flags).flatMap(([key, flag]) =>
    program.getOptionValueSource(key as keyof typeof opts) === 'cli' ? [flag] : [],
  )

async function startTui() {
  const given = fromCli({
    dev: '--dev',
    host: '--host',
    port: '--port',
    open: '--no-open',
    openCmd: '--open-cmd',
    splitMode: '--split-mode',
  })
  if (given.length) fail(`--tui can't be combined with ${given.join(', ')}`)
  // As a pager, read the patch on stdin unless flags or paths choose the diff.
  const choosesDiff =
    opts.patch !== undefined ||
    opts.revisions ||
    opts.from ||
    opts.to ||
    opts.interdiff ||
    opts.git ||
    files.length
  // Use isatty(0) instead of touching process.stdin, which makes a pipe
  // non-blocking and breaks the pager's synchronous read.
  const pager = !isatty(0) && !choosesDiff
  const diffSource = pager ? patchSource('-') : resolveDiffSource()
  // Loaded dynamically, as the server is below, so that a browser run never
  // loads the TUI.
  const { runTui } = await import('./tui/main.ts')
  await runTui({
    diffSource,
    pager,
    cwd,
    send,
    edit: editCmd,
    tabSize: opts.tabSize,
    poll: opts.poll,
    rawComments: !!opts.rawComments,
  }).catch((err: Error) => fail(err.message))
}

const children: ReturnType<typeof spawn>[] = []

function findCheckoutRoot(): string | null {
  const sourceRoot = import.meta.dirname
  if (existsSync(join(sourceRoot, 'vite.config.ts'))) return sourceRoot

  const packageRoot = dirname(sourceRoot)
  if (existsSync(join(packageRoot, 'vite.config.ts'))) return packageRoot

  return null
}

function cleanup(code = 0): never {
  for (const child of children) child.kill()
  process.exit(code)
}

function requireCheckoutRoot(): string {
  const checkoutRoot = findCheckoutRoot()
  if (checkoutRoot === null) {
    console.error(
      '--dev only works from a skepsis source checkout, not the installed package.\n' +
        'Clone https://github.com/oxidecomputer/skepsis and run: node cli.ts --dev',
    )
    cleanup(1)
  }
  return checkoutRoot
}

async function startBrowser() {
  const tuiOnly = fromCli({ editCmd: '--edit-cmd', rawComments: '--raw-comments' })
  if (tuiOnly.length)
    fail(`${tuiOnly.join(' and ')} ${tuiOnly.length > 1 ? 'need' : 'needs'} --tui`)
  if (send && !LOOPBACK.has(hostname === '::1' ? '[::1]' : hostname)) {
    fail(
      `--send runs a command on request from the page, so it needs a loopback\n` +
        `--host (localhost, 127.0.0.1 or ::1), not ${hostname}.`,
    )
  }
  const diffSource = resolveDiffSource()

  process.on('SIGINT', () => cleanup())
  process.on('SIGTERM', () => cleanup())

  const checkoutRoot = opts.dev ? requireCheckoutRoot() : undefined
  // Loaded dynamically so that a run that exits early (--help, a bad flag, or
  // an invalid diff source) never loads Hono and the server.
  const { startServer } = await import('./server/main.ts')
  // In development Vite owns the browser-facing port and proxies API requests
  // to this server, so leave the API on an ephemeral port. In the packaged app
  // the API server also serves the UI and can bind the requested port directly.
  const { port: apiPort, token } = await startServer({
    diffSource,
    cwd,
    hostname,
    port: opts.dev ? undefined : opts.port,
    poll: opts.poll,
    send,
    tabSize: opts.tabSize,
    splitMode: opts.splitMode,
  }).catch((err: Error) => {
    console.error(err.message)
    return cleanup(1)
  })

  // Only auto-open a browser when bound to localhost. With any other host,
  // the user is likely on a remote dev box and the browser lives elsewhere
  // — opening locally would just spawn an unwanted browser.
  const shouldAutoOpen = opts.open && hostname === 'localhost'

  if (opts.dev) {
    const viteArgs = ['vite', '--host', hostname]
    if (opts.port) viteArgs.push('--port', String(opts.port), '--strictPort')
    // Vite resolves a string --open against its own URL, fragment included.
    if (shouldAutoOpen) viteArgs.push('--open', `/#token=${token}`)
    const vite = spawn('npx', viteArgs, {
      cwd: checkoutRoot,
      stdio: 'inherit',
      env: { ...process.env, API_HOST: hostname, API_PORT: String(apiPort) },
    })
    children.push(vite)
  } else if (shouldAutoOpen) {
    const url = `http://localhost:${apiPort}/#token=${token}`
    const { cmd, args } = urlOpenCommand(url, openCmd)
    // A custom command's stderr shows, since a typo there is the user's to fix.
    const opener = spawn(cmd, args, {
      detached: true,
      stdio: ['ignore', 'ignore', openCmd ? 'inherit' : 'ignore'],
    })
    // The URL is already printed on server startup, so a failed system opener
    // (e.g. no xdg-open on illumos) needs no message — swallow the error and
    // carry on.
    opener.on('error', () => {})
    if (openCmd)
      opener.on('exit', (code) => {
        if (code) console.error(`The open command exited with status ${code}`)
      })
    opener.unref()
  }
}

// Kept last so all top-level bindings above are initialized before either runs.
if (opts.tui) await startTui()
else await startBrowser()
