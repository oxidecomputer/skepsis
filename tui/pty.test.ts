/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// End-to-end tests running the built pager (`node dist/cli.js --tui`) in a real pseudo-terminal to
// verify terminal output, clean exit, and terminal restoration. Skipped by `npm test` because they
// test the build and need a pty, which sandboxes and some CI runners lack. `npm run test:pty` runs
// them after `npm run build`, skipping them only where no pty opens.
import { execFileSync, spawn } from 'node:child_process'
import {
  cpSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { colorize, langOf, load } from './highlight.ts'
import { canPty, CLI, colorOf, runPty, screenOf, type Step } from './pty.ts'

const skip = !process.env['SKEPSIS_PTY_TESTS'] || !canPty()
const at = (p: string) => fileURLToPath(new URL(p, import.meta.url))
/** Temporary git repo copied from fixtures/demo so demo.patch paths resolve. */
const demo = realpathSync(mkdtempSync(join(tmpdir(), 'skepsis-demo-')))
cpSync(at('fixtures/demo/'), demo, { recursive: true })
execFileSync('git', ['init', '-q', demo])
/** Extracts the interior text lines of an open comment box from a screen capture. */
const box = (r: { screen: string[] }) =>
  r.screen.flatMap((l) => {
    const m = /^\s+│ ([^│]*) │/.exec(l)
    return m ? [m[1]!.trimEnd()] : []
  })
const big = at('fixtures/demo/demo.patch')
const small = at('fixtures/basic.patch')
const LEAVE = '\x1b[?2004l\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?25h\x1b[?1049l'
/** Generates 40 lines so the resulting diff exceeds a single screen. */
const lines = (word: string) =>
  Array.from({ length: 40 }, (_, i) => `${word} ${i}\n`).join('')
/** Builds a TypeScript file placing `word` at the end of a long block comment. */
const commented = (word: string) =>
  `/*\n${Array.from({ length: 10 }, (_, i) => ` * comment line ${i}`).join('\n')}\n * ${word}\n */\n`
/** Encodes a 1-based SGR mouse event for button `b` at 0-based cell `(x, y)`. */
const mouse = (b: number, x: number, y: number, end = 'M') =>
  `\x1b[<${b};${x + 1};${y + 1}${end}`
const status = (screen: string[]) => screen.findLast((l) => l.includes('skepsis ')) ?? ''

// Each test waits through timed pty steps (several seconds per test).
describe.skipIf(skip)('in a pseudo-terminal', { timeout: 30_000 }, () => {
  it('passes the patch through when stdout is not a terminal', () => {
    const text = readFileSync(small, 'utf8')
    expect(
      execFileSync('node', [CLI, '--tui'], { input: text }).toString() === text,
    ).toBeTruthy()
    const fromFile = execFileSync('node', [CLI, '--tui'], {
      stdio: [openSync(small, 'r'), 'pipe'],
    })
    expect(fromFile.toString() === text).toBeTruthy()
  })

  it('opens a short patch in the interactive TUI', async () => {
    const r = await runPty(small, [
      ['write', 'q'],
      ['wait', 3],
    ])
    expect(r.alive).toBe(false)
    expect(r.exit).toBe(0)
    // oxlint-disable-next-line no-control-regex -- escape sequences
    expect(r.raw).toMatch(/\x1b\[\?1049h/)
  })

  it("draws in the terminal background's theme from the first frame, and t saves the other", async () => {
    /** 24-bit SGR background escape sequences for the dark and light diff backgrounds. */
    const DARK = '48;2;13;17;23m'
    const LIGHT = '48;2;255;255;255m'
    const home = mkdtempSync(join(tmpdir(), 'skepsis-tui-home-'))
    const light = await runPty(big, [['answer', 'rgb:ffff/ffff/ffff']], { cwd: demo })
    // The reply came before the first frame, so no frame was dark.
    expect(light.raw).toContain(LIGHT)
    expect(light.raw).not.toContain(DARK)
    expect(await colorOf(light.raw, 30, 100, 'skepsis ', true)).toBe(0xf5f7f9)
    const toggled = await runPty(
      big,
      [
        ['answer', 'rgb:ffff/ffff/ffff'],
        ['write', 't'],
      ],
      { cwd: demo, env: { HOME: home } },
    )
    expect(await colorOf(toggled.raw, 30, 100, 'skepsis ', true)).toBe(0x161b22)
    expect(status(toggled.screen)).toMatch(/dark theme/)
    const saved = JSON.parse(
      readFileSync(join(home, '.local', 'share', 'skepsis', 'settings.json'), 'utf8'),
    )
    expect(saved).toStrictEqual({ tuiTheme: 'dark' })
    // Saved setting overrides the terminal background.
    const pinned = await runPty(small, [['answer', 'rgb:ff/ff/ff']], {
      env: { HOME: home },
    })
    expect(pinned.raw).toContain(DARK)
    // Fall back to dark when the terminal does not answer OSC 11.
    const plain = await runPty(small, [['answer']])
    expect(plain.raw).toContain(DARK)
  })

  it('q leaves the screen as it was, Q leaves the last frame', async () => {
    const before = await runPty(
      big,
      [
        ['write', 'jjj'],
        ['write', 'q'],
        ['wait', 3],
      ],
      { cwd: demo },
    )
    expect(before.alive).toBe(false)
    expect(before.raw.endsWith(LEAVE)).toBeTruthy()
    expect(!before.screen.some((l) => l.includes('skepsis '))).toBeTruthy()
    const kept = await runPty(
      big,
      [
        ['write', 'jjj'],
        ['write', 'Q'],
        ['wait', 3],
      ],
      { cwd: demo },
    )
    expect(kept.alive).toBe(false)
    expect(status(kept.screen)).toMatch(/skepsis 4\/370/)
  })

  it('V marks a hunk viewed, for the next run to open folded', async () => {
    // Use an isolated HOME so saved marks do not affect other tests.
    const home = mkdtempSync(join(tmpdir(), 'skepsis-tui-home-'))
    const marked = await runPty(
      big,
      [
        ['sleep', 0.5],
        ['write', 'jV'],
        ['sleep', 0.3],
        ['write', 'Q'],
        ['wait', 3],
      ],
      { cwd: demo, env: { HOME: home } },
    )
    expect(status(marked.screen)).toMatch(/1\/\d+ hunks viewed/)
    const state = join(home, '.local', 'share', 'skepsis')
    const log = readdirSync(state).find((f) => f.endsWith('.hunks'))!
    expect(readFileSync(join(state, log), 'utf8')).toMatch(/^\+[0-9a-f]{16} \d+\n$/)
    const again = await runPty(
      big,
      [
        ['sleep', 0.5],
        ['write', 'Q'],
        ['wait', 3],
      ],
      { cwd: demo, env: { HOME: home } },
    )
    expect(status(again.screen)).toMatch(/1\/\d+ hunks viewed/)
  })

  it("says r can't run again a diff from a command it can't tell", async () => {
    const r = await runPty(
      big,
      [
        ['sleep', 0.5],
        ['write', 'r'],
        ['sleep', 0.3],
        ['write', 'Q'],
        ['wait', 3],
      ],
      { cwd: demo },
    )
    expect(r.raw).toContain("r can't run the diff again")
  })

  it('with --patch, reads the file again for r and polling', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'skepsis-tui-patch-'))
    // diff -u output, with no git header
    const patch = '--- f.txt\n+++ f.txt\n@@ -1 +1 @@\n-old\n+first\n'
    writeFileSync(join(dir, 'change.diff'), patch)
    writeFileSync(join(dir, 'next.diff'), patch.replace('first', 'second'))
    spawn('sh', ['-c', 'sleep 2 && cp next.diff change.diff'], {
      cwd: dir,
      detached: true,
      stdio: 'ignore',
    }).unref()
    const r = await runPty(
      '/dev/null',
      [
        ['sleep', 1],
        ['write', 'r'],
        ['sleep', 2.5],
        ['write', 'r'],
        ['sleep', 0.5],
        ['write', 'Q'],
        ['wait', 3],
      ],
      { cwd: dir, args: ['--patch', 'change.diff'], env: { SKEPSIS_POLL_MS: '300' } },
    )
    expect(r.raw).toContain("The diff hasn't changed")
    expect(r.raw).toContain('The diff changed on disk')
    expect(r.screen.some((l) => l.includes('second'))).toBeTruthy()
  })

  it('refuses --patch - when stdin is a terminal', async () => {
    // No patch file, so the harness leaves stdin as the pty.
    const r = await runPty('', [['wait', 3]], { args: ['--patch', '-'] })
    expect(r.raw).toContain('--patch - reads the patch on stdin, which is a terminal')
    expect(r.alive).toBe(false)
    expect(r.exit).not.toBe(0)
  })

  it("as jj's pager, runs jj's diff again with r, and shows a change on disk at r", async () => {
    const repo = mkdtempSync(join(tmpdir(), 'skepsis-tui-jj-'))
    const env = { JJ_CONFIG: join(repo, '..', `${repo.split('/').at(-1)}.toml`) }
    writeFileSync(env.JJ_CONFIG, '[user]\nname = "Test"\nemail = "test@example.com"\n')
    const jj = (...args: string[]) =>
      execFileSync('jj', args, { cwd: repo, env: { ...process.env, ...env } })
    jj('git', 'init', '--quiet')
    writeFileSync(join(repo, 'f.txt'), lines('old'))
    jj('new', '--quiet')
    writeFileSync(join(repo, 'f.txt'), lines('new'))
    // Modify the file on disk while the pager is open.
    spawn('sh', ['-c', `sleep 2 && printf 'added\\n' >> ${join(repo, 'f.txt')}`], {
      detached: true,
      stdio: 'ignore',
    }).unref()
    const pager = JSON.stringify(['node', CLI, '--tui'])
    const r = await runPty(
      '/dev/null',
      [
        ['sleep', 1],
        ['write', 'r'],
        ['sleep', 0.3],
        ['write', 'G'],
        ['sleep', 2.5],
        ['write', 'r'],
        ['sleep', 0.5],
        ['write', 'Q'],
        ['wait', 3],
      ],
      {
        cwd: repo,
        env: { ...env, SKEPSIS_POLL_MS: '300' },
        command: [
          'jj',
          '--config',
          `ui.pager=${pager}`,
          '--config',
          'ui.paginate="auto"',
          'diff',
          '--git',
        ],
      },
    )
    expect(r.raw).toContain("The diff hasn't changed")
    // Capture the frame showing the change notice before refreshing.
    const notice = r.raw.indexOf('The diff changed on disk')
    expect(notice).toBeGreaterThan(0)
    const before = await screenOf(
      r.raw.slice(0, r.raw.indexOf('\x1b[?2026l', notice)),
      30,
      100,
    )
    expect(before.some((l) => l.includes('r refresh'))).toBeTruthy()
    expect(before.some((l) => l.includes('added'))).toBeFalsy()
    // After pressing `r`, the updated diff is shown and the notice clears.
    expect(r.screen.some((l) => l.includes('added'))).toBeTruthy()
    expect(r.screen.some((l) => l.includes('changed on disk'))).toBeFalsy()
    expect(status(r.screen)).toContain('f.txt')
  })

  it("as jj's pager, colors a hunk inside a block comment as the whole file reads", async () => {
    const repo = mkdtempSync(join(tmpdir(), 'skepsis-tui-whole-'))
    const env = { JJ_CONFIG: join(repo, '..', `${repo.split('/').at(-1)}.toml`) }
    writeFileSync(env.JJ_CONFIG, '[user]\nname = "Test"\nemail = "test@example.com"\n')
    const jj = (...args: string[]) =>
      execFileSync('jj', args, { cwd: repo, env: { ...process.env, ...env } })
    jj('git', 'init', '--quiet')
    writeFileSync(join(repo, 'a.ts'), commented('old'))
    jj('new', '--quiet')
    writeFileSync(join(repo, 'a.ts'), commented('new'))
    const pager = JSON.stringify(['node', CLI, '--tui'])
    const [rows, cols] = [8, 80]
    const r = await runPty(
      '/dev/null',
      [
        ['sleep', 1.5],
        ['write', 'Q'],
        ['wait', 3],
      ],
      {
        cwd: repo,
        env,
        rows,
        cols,
        command: [
          'jj',
          '--config',
          `ui.pager=${pager}`,
          '--config',
          'ui.paginate="auto"',
          'diff',
          '--git',
        ],
      },
    )
    await load([langOf('a.ts')])
    const comment = colorize('/* comment */', 'ts')![0]![1]
    expect(await colorOf(r.raw, rows, cols, 'comment line 9')).toBe(comment)
  })

  it('a bracketed paste goes into the comment box as text, and enter sends it', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'skepsis-tui-')), 'comments.jsonl')
    const r = await runPty(
      big,
      [
        ['write', 'jjjc'],
        ['write', '\x1b[200~pasted\nacross lines q\x1b[201~'],
        ['write', '\r'],
        ['sleep', 0.5],
        ['write', 'q'],
        ['wait', 3],
      ],
      { cwd: demo, args: ['--send', `cat >> ${out}`] },
    )
    expect(r.alive).toBe(false)
    // Patch arrived on stdin from an unknown parent command.
    expect(JSON.parse(readFileSync(out, 'utf8'))).toMatchObject({
      version: 1,
      root: demo,
      diff: { command: 'stdin', toWorkingCopy: false },
      file: '.github/workflows/ci.yml',
      side: 'additions',
      lines: [1, 1],
      text: 'pasted\nacross lines q',
    })
  })

  it('c on text dragged over sends its lines, columns, and the text in the prompt', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'skepsis-tui-')), 'comments.jsonl')
    const [rows, cols] = [12, 80]
    const first = await runPty(small, [['sleep', 0.3]], { rows, cols })
    const y0 = first.screen.findIndex((l) => l.includes('fn eleven'))
    const y1 = first.screen.findIndex((l) => l.includes('fn twelve'))
    const [x0, x1] = [first.screen[y0]!.indexOf('eleven'), first.screen[y1]!.indexOf('lve')]
    // A press, a drag to the cell before `lve`, and a release.
    await runPty(
      small,
      [
        ['write', mouse(0, x0, y0) + mouse(32, x1 - 1, y1) + mouse(0, x1 - 1, y1, 'm')],
        ['sleep', 0.2],
        ['write', 'cwhy these?\r'],
        ['sleep', 0.5],
        ['write', 'q'],
        ['wait', 3],
      ],
      { rows, cols, args: ['--send', `cat >> ${out}`] },
    )
    const sent = JSON.parse(readFileSync(out, 'utf8'))
    expect(sent).toMatchObject({
      file: 'src/lib.rs',
      side: 'additions',
      lines: [10, 11],
      columns: [3, 6],
      text: 'why these?',
    })
    expect(sent.prompt).toContain('fn ⟦eleven() {}\nfn twe⟧lve() {}')
  })

  it('shows a failed send in the comment box, with stderr or else the status and stdout', async () => {
    const sendWith = (command: string) =>
      runPty(
        big,
        [
          ['write', 'jjjchello'],
          ['sleep', 0.3],
          ['write', '\r'],
          ['sleep', 1],
        ],
        { cwd: demo, args: ['--send', command], rows: 16, cols: 80 },
      )
    expect(box(await sendWith('echo boom >&2; exit 3'))).toStrictEqual(['hello', 'boom'])
    expect(box(await sendWith('echo "bad request"; exit 2'))).toStrictEqual([
      'hello',
      '--send command exited with 2',
      'bad request',
    ])
  })

  it('kitty keys are pushed when the terminal answers, and read as CSI u', async () => {
    const r = await runPty(
      big,
      [['answer'], ['write', 'jjj'], ['write', '\x1b[120u\x1b[106u'], ['sleep', 0.3]],
      { cwd: demo },
    )
    expect(r.raw.includes('\x1b[>1u')).toBeTruthy()
    expect(status(r.screen)).toMatch(/2 lines selected/)
    const plain = await runPty(
      big,
      [
        ['write', 'q'],
        ['wait', 3],
      ],
      { cwd: demo },
    )
    expect(!plain.raw.includes('\x1b[>1u')).toBeTruthy()
    const popped = await runPty(big, [['answer'], ['write', 'q'], ['wait', 3]], {
      cwd: demo,
    })
    expect(popped.raw.endsWith('\x1b[<u' + LEAVE)).toBeTruthy()
  })

  it('images go as PNG files with Unicode placeholders, and are deleted on quit', async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'skepsis-img-')))
    try {
      execFileSync('git', ['init', '-q', repo])
      cpSync(at('fixtures/demo/old/docs/diagram.png'), join(repo, 'diagram.png'))
      execFileSync('git', ['add', 'diagram.png'], { cwd: repo })
      execFileSync(
        'git',
        ['-c', 'user.name=test', '-c', 'user.email=test@test', 'commit', '-qm', 'init'],
        { cwd: repo },
      )
      cpSync(at('fixtures/demo/docs/diagram.png'), join(repo, 'diagram.png'))
      const r = await runPty(
        '',
        [['answer'], ['sleep', 0.5], ['write', 'q'], ['wait', 3]],
        { cwd: repo, args: ['--git', '-f', 'HEAD'] },
      )
      expect(r.alive).toBe(false)
      const sends = [
        // oxlint-disable-next-line no-control-regex -- escape sequences
        ...r.raw.matchAll(/\x1b_Ga=T,f=100,t=d,i=(\d+),U=1,c=(\d+),r=(\d+),q=2,m=[01];/g),
      ].map((m) => m.slice(1).map(Number))
      // The inline diff's old and new sides.
      expect(sends.length).toBe(2)
      expect(r.raw.includes('\u{10EEEE}')).toBeTruthy()
      for (const [id] of sends)
        expect(r.raw.includes(`\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`)).toBeTruthy()
      // Without a kitty graphics reply, render the regular Binary file note.
      const plain = await runPty('', [['sleep', 0.5]], {
        cwd: repo,
        args: ['--git', '-f', 'HEAD'],
      })
      expect(!plain.raw.includes('\x1b_Ga=T')).toBeTruthy()
      expect(plain.screen.some((l) => l.includes('Binary file'))).toBeTruthy()
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('the cell size is asked for again after a resize', async () => {
    const r = await runPty(big, [['answer'], ['resize', 24, 80]], { cwd: demo })
    expect(r.raw.split('\x1b[16t').length - 1).toBe(2)
  })

  for (const [name, steps, code] of [
    [
      'SIGTERM',
      [
        ['signal', 'TERM'],
        ['wait', 2],
      ],
      143,
    ],
    [
      'SIGINT',
      [
        ['signal', 'INT'],
        ['wait', 2],
      ],
      130,
    ],
    [
      'SIGHUP',
      [
        ['signal', 'HUP'],
        ['wait', 2],
      ],
      129,
    ],
  ] as [string, Step[], number][]) {
    it(`${name} puts the terminal back and exits`, async () => {
      const r = await runPty(big, [['write', 'j'], ...steps], { cwd: demo })
      expect(r.alive).toBe(false)
      expect(r.exit).toBe(code << 8)
      expect(r.raw.endsWith(LEAVE)).toBeTruthy()
    })
  }

  it('q quits where a lexer module fails to load', async () => {
    // Copy the built CLI and replace the Rust lexer with a stub that throws on import.
    const dist = join(mkdtempSync(join(tmpdir(), 'skepsis-tui-')), 'dist')
    cpSync(join(CLI, '..'), dist, { recursive: true })
    writeFileSync(join(dist, 'lexers', 'rust.js'), 'throw new Error("broken lexer")\n')
    const patch = join(dist, 'p.patch')
    const body = Array.from({ length: 60 }, (_, i) => `+let x${i} = ${i};\n`).join('')
    writeFileSync(
      patch,
      `diff --git a/m.rs b/m.rs\nindex 1111111..2222222 100644\n--- a/m.rs\n+++ b/m.rs\n@@ -0,0 +1,60 @@\n${body}`,
    )
    const r = await runPty(
      patch,
      [
        ['sleep', 1],
        ['write', 'q'],
        ['wait', 3],
      ],
      { command: ['node', join(dist, 'cli.js'), '--tui'] },
    )
    expect(r.alive).toBe(false)
  })

  it('ctrl-c stops the pager and the command still writing its patch', async () => {
    const empty = join(mkdtempSync(join(tmpdir(), 'skepsis-tui-')), 'empty')
    writeFileSync(empty, '')
    // Simulate a slow upstream command (like `git log -p`) holding the pipe open for 8 seconds.
    const r = await runPty(
      empty,
      [
        ['sleep', 1],
        ['write', '\x03'],
        ['wait', 3],
      ],
      { command: ['sh', '-c', `sleep 8 | node ${CLI} --tui`] },
    )
    expect(r.alive).toBe(false)
  })

  it('exits when its terminal closes', async () => {
    const r = await runPty(big, [['write', 'j'], ['close'], ['wait', 3]], { cwd: demo })
    expect(r.alive).toBe(false)
  })

  it('the selection over wide characters copies by display width', async () => {
    // Drag from the second to the fourth wide character of `中文字符和`; OSC 52 has the copy.
    const unicode = at('fixtures/unicode.patch')
    const first = await runPty(unicode, [['write', 'jjjj']], { rows: 10, cols: 60 })
    const y = first.screen.findIndex((l) => l.includes('中文字符和'))
    // Everything before it on the line is ASCII, so its index in the string is its column.
    const x = first.screen[y]!.indexOf('中')
    const sgr = (b: number, col: number, end = 'M') =>
      `\x1b[<${b};${col + 1};${y + 1}${end}`
    const r = await runPty(
      unicode,
      [
        ['write', 'jjjj'],
        ['write', sgr(0, x + 2) + sgr(32, x + 7) + sgr(0, x + 7, 'm')],
      ],
      { rows: 10, cols: 60 },
    )
    // oxlint-disable-next-line no-control-regex -- escape sequences
    const copied = /\x1b\]52;c;([A-Za-z0-9+/=]*)\x07/.exec(r.raw)
    expect(Buffer.from(copied?.[1] ?? '', 'base64').toString()).toBe('文字符')
  })

  it('o hands the terminal to the edit command, then shows the edited diff', async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'skepsis-tui-edit-')))
    execFileSync('git', ['init', '-q', repo])
    writeFileSync(join(repo, 'a.ts'), 'const a = 1\nconst b = 2\n')
    execFileSync('git', ['add', 'a.ts'], { cwd: repo })
    execFileSync(
      'git',
      ['-c', 'user.name=test', '-c', 'user.email=test@test', 'commit', '-qm', 'init'],
      { cwd: repo },
    )
    writeFileSync(join(repo, 'a.ts'), 'const a = 1\nconst b = 3\n')
    const args = join(repo, 'args')
    // Reads a key from its stdin, which only the terminal can give it, then edits the file.
    const command = `read key; echo "$1 $2 $key" > "${args}"; echo 'const c = 4' >> "$1"`
    const r = await runPty(
      '/dev/null',
      [
        ['write', 'jjjj'],
        ['write', 'o'],
        ['sleep', 0.5],
        ['write', 'x\r'],
        ['sleep', 1],
        ['write', 'q'],
        ['wait', 3],
      ],
      { cwd: repo, args: ['-f', 'HEAD'], env: { SKEPSIS_EDIT: command } },
    )
    expect(readFileSync(args, 'utf8')).toBe(`${join(repo, 'a.ts')} 2 x\n`)
    // The frame before quitting shows the edit.
    const last = r.raw.lastIndexOf(LEAVE)
    const before = await screenOf(r.raw.slice(0, last), 30, 100)
    expect(before.some((l) => l.includes('const c = 4'))).toBeTruthy()
    // q quit, which it reads only in raw mode, and the terminal was put back.
    expect(r.exit).toBe(0)
    expect(r.raw.endsWith(LEAVE)).toBeTruthy()
    // The alternate screen stayed up while the command ran, so only quitting left it.
    expect(r.raw.split('\x1b[?1049l').length).toBe(2)
  })

  it('ctrl-c during the edit command interrupts it without killing skepsis', async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'skepsis-tui-edit-sigint-')))
    execFileSync('git', ['init', '-q', repo])
    writeFileSync(join(repo, 'a.ts'), 'const a = 1\n')
    execFileSync('git', ['add', 'a.ts'], { cwd: repo })
    execFileSync(
      'git',
      ['-c', 'user.name=test', '-c', 'user.email=test@test', 'commit', '-qm', 'init'],
      { cwd: repo },
    )
    writeFileSync(join(repo, 'a.ts'), 'const a = 2\n')
    const r = await runPty(
      '/dev/null',
      [
        ['write', 'o'],
        ['sleep', 0.5],
        ['write', '\x03'],
        ['sleep', 0.5],
        ['write', 'q'],
        ['wait', 3],
      ],
      { cwd: repo, args: ['-f', 'HEAD'], env: { SKEPSIS_EDIT: ': "$1"; exec sleep 10' } },
    )
    const last = r.raw.lastIndexOf(LEAVE)
    const before = await screenOf(r.raw.slice(0, last), 30, 100)
    expect(before.join('\n')).toContain('The edit command was killed (SIGINT)')
    expect(r.exit).toBe(0)
    expect(r.raw.endsWith(LEAVE)).toBeTruthy()
  })

  it('starts with raw <review> lines with --raw-comments as a pager, or SKEPSIS_RAW_COMMENTS', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'skepsis-tui-raw-'))
    const patch = join(dir, 'review.diff')
    writeFileSync(
      patch,
      '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,4 @@\n const a = 1\n+// <review>\n+// why?\n+// </review>\n',
    )
    const steps: Step[] = [
      ['sleep', 1],
      ['write', 'Q'],
      ['wait', 3],
    ]
    const pager = await runPty(patch, steps, { cwd: dir, args: ['--raw-comments'] })
    const standalone = await runPty('/dev/null', steps, {
      cwd: dir,
      args: ['--patch', 'review.diff'],
      env: { SKEPSIS_RAW_COMMENTS: '1' },
    })
    for (const r of [pager, standalone]) {
      expect(r.screen.join('\n')).toContain('+// <review>')
      expect(r.screen.join('\n')).not.toContain('╭─ Comment')
    }
    // Without either, the block is a box.
    const boxed = await runPty(patch, steps, { cwd: dir })
    expect(boxed.screen.join('\n')).toContain('╭─ Comment')
  })

  it('writes a working-copy <review> comment with c and resolves it with R', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'skepsis-tui-wc-'))
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: repo,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'test',
          GIT_AUTHOR_EMAIL: 't@example.com',
          GIT_COMMITTER_NAME: 'test',
          GIT_COMMITTER_EMAIL: 't@example.com',
        },
      })
    git('init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'a.ts'), 'const a = 1\nconst b = 2\n')
    git('add', 'a.ts')
    git('commit', '-q', '-m', 'init')
    writeFileSync(join(repo, 'a.ts'), 'const a = 1\nconst b = 3\n')
    // Standalone --tui against working copy: move to `+const b = 3`, comment, refresh shows it,
    // then move onto the inserted `<review>` line and resolve with R.
    const r = await runPty(
      small,
      [
        ['write', 'jjjj'],
        ['write', 'cwhy three?\r'],
        ['sleep', 1],
        // Cursor lands on the newly inserted comment, so R resolves it immediately.
        ['write', 'R'],
        ['sleep', 1],
        ['write', 'q'],
        ['wait', 3],
      ],
      { command: ['node', CLI, '--tui', '-f', 'HEAD'], cwd: repo },
    )
    expect(r.exit).toBe(0)
    expect(r.raw).toContain('R resolve ─╮')
    expect(r.raw).toContain('resolved: a.ts:3')
    expect(readFileSync(join(repo, 'a.ts'), 'utf8')).toBe('const a = 1\nconst b = 3\n')
  })
})
