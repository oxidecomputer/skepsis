# Reviewing with skepsis

skepsis is a pager for `jj diff` that lets you **comment on lines** and send
the comments to another program. It reads the patch on stdin and the keys from
the terminal, so it works as the pager `jj` starts.

![How the patch and the keys reach skepsis](diagram.png)

## Starting

Pipe a patch into it, and give it a command for the comments:

```sh
jj diff --git | skepsis --send 'jj-review comment'
```

## Keys

- `j` and `k` move the cursor
- `f` shows the changed files, and `ctrl-p` finds one by name
- `m` previews a Markdown file, like this one
- `q` quits

| Key | Does | Needs |
|-----|------|-------|
| `c` | comment on the line | `--send` |
| `s` | side by side | |
| `y` | copy the lines | a clipboard |

## Comments

Press `c` on a line to write a comment. Each comment goes to the command as
one JSON object:

```rust
#[derive(serde::Deserialize)]
struct Comment {
    file: String,
    line: u32,
    end_line: Option<u32>,
    text: String,
}
```

> Comments are not saved by skepsis itself: the command decides what to do
> with them.

See the [jj docs on pagers](https://jj-vcs.github.io/jj/latest/config/#pager) to make skepsis the pager.
