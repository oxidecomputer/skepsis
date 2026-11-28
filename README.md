# skepsis

> [σκέψις](https://www.perseus.tufts.edu/hopper/text?doc=Perseus:text:1999.04.0057:entry=ske/yis): viewing, perception by the senses. Examination, speculation, consideration.

A fast, fully local browser-based code review UI. Review your (or your agent's) diff _before_ inflicting it on the world.

- Fast even with huge diffs
- GitHub-style split or unified diff view with syntax highlighting
- Mark files as viewed
- Inline review comments are written directly into source files as code comments or piped to a specified command
- Works with [jj](https://jj-vcs.dev/) and git (tries jj first, falls back to git)
- Vim-style navigation shortcuts (press `?` to see the list)

https://github.com/user-attachments/assets/698365ab-964c-4e38-a605-82bec4879f60

## Setup

Requires [Node.js](https://nodejs.org/) v22+.

Run it without installing:

```
npx @oxide/skepsis
```

`npx` may reuse a cached package version. To force the newest published
version, run:

```
npx @oxide/skepsis@latest
```

To install a persistent command:

```
npm install --global @oxide/skepsis
skepsis
```

Either way, you may want a shorter alias:

```
alias sk="npx @oxide/skepsis"
```

## Usage

Takes `-r`/`--revision`, `-f`/`--from`, and `-t`/`--to` flags for specifying
the commit range. The VCS is auto-detected. In jj mode, the flags are passed
straight to `jj diff`. In git mode, they have to be translated slightly. See the
examples below.

Each invocation picks a free port by default, so you can run multiple instances
simultaneously. To use a specific port, pass `--port`/`-p`:

```
skepsis --port 8080
```

Use `--host` as well if the server needs to be reachable from another machine:

```
skepsis --host 0.0.0.0 --port 8080
```

In `--dev` mode, `--port` sets the browser-facing Vite port; the proxied API
server continues to use a free port.

skepsis opens the page in a browser when it starts on localhost. Pass
`--no-open` to skip that, for example when a script starts it in the
background: once the server is listening, it prints one line to stdout,
`skepsis on <url> (<diff command>)`.

The URL ends in `#token=…`, a secret made fresh on each run. The page needs it
to talk to the server, so open that URL, not just the host and port. After that,
reloads and new tabs on the same address work in that browser; a different
browser needs the full URL again.

To open it some other way, such as in a particular browser or a window of
its own, pass `--open-cmd <command>` (or set `SKEPSIS_OPEN` in the
environment). skepsis runs it with `sh -c`, with the URL appended as the last
argument:

```
skepsis --open-cmd 'open -a Firefox'
```

`--dev` mode ignores it, since Vite opens the page itself.

Tabs are two columns wide by default. To change that, pass `--tab-size
<columns>` (or set `SKEPSIS_TAB_SIZE` in the environment):

```
skepsis --tab-size 8
```

### jj examples

The examples use `skepsis`, the installed bin name. An `sk` alias works the
same way.

```
skepsis                          # review branch vs trunk, GitHub PR style
                                 # (jj diff --from 'fork_point(trunk() | @)')
skepsis -r @                     # review working copy only
skepsis -r 'mybranch..@'         # review a range
skepsis -f main -t @             # diff between two revisions
skepsis --interdiff -f mybranch@origin -t mybranch
                                 # review changes to a commit since push
                                 # (jj interdiff)
```

In jj repos, `--interdiff` (used with `-f`, `-t`, or both) runs `jj interdiff`,
rebasing the `--from` revision onto the `--to` revision's parents before
diffing. After you amend and rebase a commit, `-f A -t B` includes upstream
changes from the rebase, while `--interdiff` shows only what changed in the
commit itself. A changed description shows as a file named
`JJ-COMMIT-DESCRIPTION`. If rebasing `--from` conflicts, jj conflict markers
appear as removed lines on the old side. Line expansion and inline comments are
disabled for interdiffs (`--send` still works).

### git examples

Ranges passed with `-r` are passed through verbatim to `git diff`.

```
skepsis                          # review branch + working tree vs origin
                                 # (git diff --merge-base origin/HEAD; falls
                                 # back to origin/main, origin/master, main,
                                 # master)
skepsis -f main                  # diff since main: git diff main HEAD
skepsis -r main..my-branch       # review commits on my-branch
skepsis -r HEAD~5..HEAD          # review the last 5 commits
skepsis -f v1.2.0 -t v1.3.0      # compare two tags
skepsis --git                    # force git in a jj-colocated repo
```

### In the terminal

`--tui` shows the diff in the terminal instead of a browser, with no server. It
works two ways:

- As a pager: with the patch on stdin, as when jj or git runs it as its pager,
  it shows that patch. See below to set it up.
- On its own: with a range flag, `--git`, or paths, or with stdin a terminal, it
  runs the diff those flags give, as the browser would.

To use it as jj's pager, or as git's for its diffs:

```
jj config set --user ui.pager 'skepsis --tui'
jj config set --user ui.diff-formatter :git
git config --global pager.diff 'skepsis --tui'
git config --global pager.show 'skepsis --tui'
```

jj has one pager for every command. Output that isn't a patch, such as `jj
log`'s, is printed as is without paging. To keep `less` for those, pipe the
patch instead: `jj diff --git | skepsis --tui`.

If the patch fits the screen, skepsis prints it and exits, as `less -F` does.
When stdout isn't a terminal, the patch is passed through unchanged.

As a pager, skepsis reads the command that printed the patch from its parent
process, on Linux and, with Node 26 or later, on macOS. It can run `jj diff`,
`jj show`, and `jj interdiff` again, with their range flags and paths. For git,
for output options such as `--stat` or `--context`, and for any other command,
it has nothing to run again.

`--send` works as it does in the page: `c` opens a comment box on the cursor's
line, lines selected with `x`, or text selected in the diff with the mouse.
`enter` sends it with the same JSON, including `columns` and the marked excerpt
in `prompt` for selected text. While the box is open, the text stays selected.
If the command fails, the box stays open with the comment and shows the
command's stderr, or else its exit status and the end of its stdout. As a pager
with nothing to run again, the JSON's `diff.command` is `stdin` and
`diff.toWorkingCopy` is false. `--open-cmd` opens the links clicked in the
Markdown preview, and `--tab-size` applies too. `--host`, `--port`, `--no-open`,
and `--dev` are for the browser. `--tui` refuses them.

`r` runs the diff again and shows it, keeping the cursor on the same line at
the same place on the screen, or says that the diff is empty now. Hunks that
changed come back unviewed. While the diff ends at the working copy, skepsis
also runs it every two seconds, as the page does, unless you pass `--no-poll`.
When that finds a different diff, the diff on screen stays. A notice at the
bottom right (or top right if the cursor would be under it) shows "The diff
changed on disk · N files · r refresh" and the changed files until you press
`r`, or until the diff changes back. In a comment box, `r` is typed as text, so
close the box first.

Syntax colors come first from each hunk's own lines, then from the whole file
once skepsis has read both versions, by the blob ids in the patch or, for a git
working tree, from disk. So a hunk that starts inside a multi-line string or
block comment isn't colored inside out. Hunks keep their own colors when a
version's lines don't match the hunk, when the file is over 512 KB or minified,
or when the patch is printed because it fits on one screen.

Press `?` for the keys. Besides moving, folding, and searching, there's side by
side (`s`, automatic from 160 columns), a files panel (`b`), a fuzzy file picker
(`ctrl-p`), and text selection with the mouse, copied when you let go. `m` shows
the cursor's file rendered: a Markdown preview, with images in terminals that
support the kitty graphics protocol, or an image file's old and new versions.
The new version is the one in the diff, from the repository, or for a git
working tree, from disk.
Outside a search, `n` and `p` go to the next and previous file. In a search,
`n` and `N` go to the next and previous match. `ctrl-c` quits, as `q` does.
While the patch is still coming, it also stops the command writing it, as it
would without skepsis.

## How it works

The CLI starts a local HTTP server that shells out to `jj diff`
or `git diff`, then serves the diff to a React frontend that uses
[`@pierre/diffs`](https://diffs.com/) to render it with syntax highlighting.

While the page is visible, it reruns the diff every few seconds in the
background, and again as soon as you come back to the tab. When the diff has
changed, it shows a toast with a Refresh button and a list of which files
changed and by how many lines. The displayed diff never changes under you on
its own. Pass `--no-poll` to turn this off.

The npm package ships compiled CLI/server JavaScript plus a prebuilt frontend
bundle, so installing or running with `npx` does not build anything. In dev
mode (`--dev`), a Vite dev server runs alongside the API server with hot
reload from a source checkout.

### Comments

Review comments are inserted into the source files, so they show up in your VCS
diff and are visible to coding agents. They can be resolved (deleted) from the
UI. Comments are only enabled when the diff includes the working copy (e.g.,
a revset ending in `@` for jj, or an open-ended range ending at the working
tree for git), since that's where the inserted lines land. The default diff
in both modes ends at the working copy, so comments are enabled by default.

A comment goes in right after the line it's on. A comment on several lines goes
after the last of them, and its open tag says how many it covers, counting up
from the tag:

```ts
const start = Number(match[1])
const end = Number(match[2])
// <review covers="2 lines above">
// What about NaN?
// </review>
```

Selecting text in the diff also opens the comment box, to comment on part of a
line rather than the whole thing. The box opens directly under the selection,
and the selected text stays highlighted while you write. Selecting whole lines
(a triple-click, say) is the same as commenting from the gutter. While the box
is empty, clicking elsewhere in the code closes it, and ⌘C copies the selected
text. The open tag quotes the selection, eliding the middle if it's long:
`<review on="Number(match[1])">`.

### Marking files viewed

Viewed state is stored per file in `~/.local/share/skepsis/` using the file's
content hash (the git object ID from the diff header). If the file changes, the
hash no longer matches and it automatically shows as unviewed again.

With `--tui`, `v` marks the cursor's file viewed or not, as on the page, which
shows the same marks. `V` marks a single hunk, which only the terminal shows. A
file whose hunks are all marked is marked too. Hunk marks are kept beside the
file marks, in the format of jjr, a terminal diff reviewer, so the two share
them. What is viewed opens folded, with a check on its header.

### Sending comments to another program

`--send <command>` (or `SKEPSIS_SEND` in the environment) adds a **Send** button
to the comment box, which pipes the comment to a shell command instead
of writing it into the file. Use it to pass review comments straight to a coding
agent, a tmux pane, or a log. There is not chat UI in skepsis (yet) so replies
from the agent will appear in that session, wherever it is. Send works
in some cases that inline comments can't (because there is no file to write): on
removed lines, and on diffs that don't end at the working copy. The **Comment**
button continues to write a `<review>` marker in the file as usual. When you
send a comment on selected text, the message includes where the selection
starts and ends.

The only way to set the command is `--send` or `SKEPSIS_SEND`. skepsis never
reads it from the repo contents, so reviewing someone else's branch
can't make it run a command they chose. Only the page skepsis opened can
trigger a send (see Security below).

skepsis runs the command with `sh -c` in the directory it was started in. The
command inherits skepsis's environment (which is how the agent samples find
their session), plus `SKEPSIS_URL`, the page's address, and `SKEPSIS_ROOT`, the
directory skepsis was started in. It gets the comment on stdin as one line of
JSON whose `prompt` field is the whole comment as a message. Some sample
commands to start from:

```sh
# Claude Code. CLAUDE_CODE_MESSAGING_SOCKET is only set in commands the session
# runs; from any other shell, use the session's socket path instead
# (/tmp/cc-socks/<pid of claude>.sock)
SKEPSIS_SEND='jq -c "{type:\"user\",message:{role:\"user\",content:.prompt}}" | nc -U "$CLAUDE_CODE_MESSAGING_SOCKET"'

# Codex. CODEX_THREAD_ID is likewise only set inside the session
SKEPSIS_SEND='codex queue --thread "$CODEX_THREAD_ID" --message "$(jq -r .prompt)"'

# a tmux pane named review, pasted so newlines don't submit early
SKEPSIS_SEND='jq -r .prompt | tmux load-buffer -b skepsis - && tmux paste-buffer -p -d -b skepsis -t review && tmux send-keys -t review Enter'

# a log file
SKEPSIS_SEND='jq -c . >> ~/review-comments.jsonl'
```

<details>
<summary>JSON format and exit status</summary>

The JSON sent to stdin looks like this:

````json
{
  "version": 1,
  "root": "/home/me/project",
  "diff": { "command": "jj diff -r @-", "toWorkingCopy": false },
  "file": "src/a.ts",
  "side": "additions",
  "lines": [42, 45],
  "columns": null,
  "code": [{ "lines": [41, 46], "text": "const z = 0\nconst a = 1\n…" }],
  "changes": [
    {
      "deletions": [42, 42],
      "additions": [42, 43],
      "diff": "-const a = 0\n+const a = 1\n+const b = 2"
    }
  ],
  "blob": "9daeafb",
  "text": "why two?",
  "prompt": "Review comment on src/a.ts, lines 42–45 (new side of `jj diff -r @-`), in lines 41–46:\n\n```\nconst z = 0\nconst a = 1\n…\n```\n\nOld line 42 became new lines 42–43:\n\n```diff\n-const a = 0\n+const a = 1\n+const b = 2\n```\n\nwhy two?"
}
````

`side` is `additions` or `deletions`, and `lines` (1-based, inclusive) are in
that side's numbering. `columns` is set when the comment is on selected text
rather than whole lines: where the text starts in the first line and ends
(exclusive) in the last, 0-based, in UTF-16 code units. The prompt then marks
the text in the excerpt with `⟦` and `⟧`. `code` is an excerpt of that side around the lines
commented on, in runs of consecutive lines, each with its own first and last
line. There's more than one run when the lines commented on span lines the
diff doesn't show. `changes` lists the changes among the
lines commented on, or is null when they are all context lines. Each entry is
one run of removed and added lines. It has `deletions` and `additions`, each
the first and last line removed or added, in its own side's numbering, or null
when that side has none. It also has `diff`, the change as a unified diff,
which the prompt includes too. Where a side has more than 12 lines, `diff` has
12 lines of each side, from two lines before the first line commented on, with
`…` lines for what it leaves out. `blob` is the ID of the
version of the file those line numbers refer to (old or new, by `side`), or
null where the diff has none, as for an added file's old side or a pure
rename. It's the version on the page, which is older than the file on disk if
the file changed since the page last refreshed. `prompt` is all of it as plain text, for consumers that only want a
message.

Exit 0 means the comment was delivered, and the page keeps the comment in the
diff, under the line it was on, until you dismiss it or reload. skepsis ignores
stdout. Any other exit, or running past 10 seconds, is a failure: the page shows
stderr (or the exit status) and keeps the comment in the box. Sends run one at a
time, in the order they were submitted.

</details>

<details>
<summary>Notes on security</summary>

A request to `/api/send` can't set the command, but it does pipe arbitrary text
to it, so lock down who is allowed to hit the endpoint by requiring a token. The
token is generated per run of the server and passed to the page in the `#token=`
fragment of the URL it opens. The page keeps it in `localStorage`, which only
pages on that host and port can read. This keeps out other websites in the
browser and anything coming in through a forwarded port. It doesn't keep out
other users on the machine or other processes running as you.

As a backup, `--send` also requires a loopback `--host`, and `/api/send` rejects
requests whose `Host` isn't a loopback name or whose `Origin`
isn't the page's own.

</details>

## Embedding

A Node server can mount the review page under any URL prefix, serving any
number of diffs in one process:

```ts
import { createApp } from '@oxide/skepsis'

const app = await createApp({
  cwd, // absolute path of the repository root; jj or git runs here
  revisions: 'abc', // or from and to, as for the CLI's -r, -f, and -t
  send: async (payload, signal) => { ... }, // payload.prompt is the message; throw to report an error
})

// In the host's handler for requests under `${prefix}/`, where prefix has no trailing slash
const url = new URL(request.url)
url.pathname = url.pathname.slice(prefix.length)
const res = await app.fetch(new Request(url, request))

// The URL to open in the browser
const page = `http://localhost:${port}${prefix}/#token=${app.token}`
```

`createApp` takes the same diff options as the CLI: `revisions`, or `from` and
`to`, plus `interdiff` and `files`. It uses the CLI's default diff when
`revisions`, `from`, and `to` are all left out. `vcs` is `'jj'` or `'git'`,
detected when left out. `cwd` has to be the root of the jj workspace or git
worktree, not a directory below it. `createApp` rejects if `cwd` isn't a root,
on a combination of options the CLI refuses, or if a first run of the diff
command fails.

The page makes every request relative to its own URL, so it works at any path
ending in `/`. The host removes its prefix before calling `app.fetch`. On Node
26.11 or later, a host served by `@hono/node-server` older than 2.1.8 gets
"Illegal invocation" from `new Request(url, request)`
([honojs/node-server#408](https://github.com/honojs/node-server/issues/408)).
A host that bundles its own server has to leave `@oxide/skepsis` out of the
bundle, since the library finds the page's files relative to its own module.

`send` is called with the [JSON payload](#sending-comments-to-another-program)
and an `AbortSignal`. An error it throws is shown in the page. Sends run one at
a time, in order. After 10 s (`sendTimeoutMs`), skepsis reports a timeout,
aborts the signal, and goes on to the next send. It can't stop the function, so
one that ignores the signal may still deliver its comment, possibly after a
later one. Pass the signal to `fetch` or whatever else does the delivery.
Without `send`, the page has no Send button.

The app is guarded the way the CLI's server is unless `guard` is false. Leave
the guard on unless the host checks requests itself. With it on:

- API requests need `app.token`, which the page reads from `#token=` in the
  URL it is opened at.
- `/api/send` also needs a loopback `Host` and an `Origin` of `http://` plus
  that host. Send only works when the host is reached on loopback over plain
  http.
- Each `createApp` call makes a new token. Keep the app for as long as its
  page may be open, since a page opened with an earlier app's token gets a 401.

A host that checks requests itself passes `guard: false`. `app.token` is then
null, and the page's URL needs no fragment.

## Development

Clone the repo when working on skepsis itself:

```
git clone https://github.com/oxidecomputer/skepsis.git
cd skepsis && npm install
```

Running from a checkout requires Node v22.18+, since the CLI runs as
TypeScript directly via Node's built-in type stripping. Point an alias at the
clone to run it from any repo:

```
alias sk="node ~/repos/skepsis/cli.ts"
```

`--dev` runs a Vite dev server with hot reload alongside the API server:

```
sk --dev
```

Before committing changes, run:

```
npm run ci
```

## Versioning

- **patch** — bug fixes, dependency bumps, internal changes
- **minor** — new features: flags, keyboard shortcuts, UI capabilities
- **major** — breaking changes to anything scriptable or on disk: removed or
  renamed flags, changed flag defaults, changed `<review>` comment or
  viewed-state formats, removed or changed fields in the `--send` JSON
  (adding a field is minor)

While the package is 0.x, the [library API](#embedding) may change in a minor
version.

## Releases

To publish a release, bump the version and land the change on `main`:

```
npm version patch --no-git-tag-version   # or minor/major — bumps package.json
jj commit -m 'v0.1.1'                    # land the bump on main via PR
```

On every push to `main`, CI checks whether the `package.json` version is
already on the registry. If not, the Release workflow pauses in a "waiting for
review" state. A required reviewer must approve the `release` environment
deployment from the workflow run before the publish proceeds. After
publishing, it creates a matching [GitHub
release](https://github.com/oxidecomputer/skepsis/releases) like `v0.1.1` with
auto-generated notes listing the PRs merged since the previous release.

To publish a canary build of a PR, go to the [Release
workflow](https://github.com/oxidecomputer/skepsis/actions/workflows/release.yml),
click "Run workflow", and enter the PR number. It publishes the PR's head as
`<version>-canary.<pr>.<sha>` under the `canary` dist-tag and comments the
version on the PR. The dispatched workflow requires the same `release`
environment approval before publishing, and only accepts PRs from branches in
this repo, not forks.
