/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Elements are keyed by position: they're rebuilt from the tokens whenever the
// source changes and never reorder, which is the case index keys are for.
/* oxlint-disable react/no-array-index-key */

import { Lexer, type Token, type Tokens } from 'marked'
import { useMemo, type ReactNode } from 'react'

/**
 * Renders markdown as React elements from marked's tokens, never as HTML. A
 * walkthrough is written by an agent that may have read untrusted code, and
 * markup that ran in the page could call the API, /api/send included. So raw
 * HTML shows as text, and links open only for http(s) and mailto.
 */
export function Markdown({ source }: { source: string }) {
  const tokens = useMemo(() => new Lexer({ gfm: true }).lex(source), [source])
  return <>{blocks(tokens)}</>
}

const SAFE_HREF = /^(https?:|mailto:)/i

function blocks(tokens: readonly Token[]): ReactNode[] {
  return tokens.map((t, i) => block(t, i))
}

function block(t: Token, key: number): ReactNode {
  switch (t.type) {
    case 'space':
      return null
    case 'paragraph':
      return <p key={key}>{inline((t as Tokens.Paragraph).tokens)}</p>
    case 'heading': {
      const h = t as Tokens.Heading
      // Group headings are h3 in the panel, so anything inside sits below
      const Tag = h.depth <= 3 ? 'h4' : 'h5'
      return <Tag key={key}>{inline(h.tokens)}</Tag>
    }
    case 'code':
      return (
        <pre key={key}>
          <code>{(t as Tokens.Code).text}</code>
        </pre>
      )
    case 'blockquote':
      return <blockquote key={key}>{blocks((t as Tokens.Blockquote).tokens)}</blockquote>
    case 'list': {
      const l = t as Tokens.List
      const items = l.items.map((item, j) => <li key={j}>{blocks(item.tokens)}</li>)
      return l.ordered ? (
        <ol key={key} start={typeof l.start === 'number' ? l.start : undefined}>
          {items}
        </ol>
      ) : (
        <ul key={key}>{items}</ul>
      )
    }
    case 'hr':
      return <hr key={key} />
    case 'table': {
      const tb = t as Tokens.Table
      return (
        <table key={key}>
          <thead>
            <tr>
              {tb.header.map((c, j) => (
                <th key={j}>{inline(c.tokens)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {tb.rows.map((row, j) => (
              <tr key={j}>
                {row.map((c, k) => (
                  <td key={k}>{inline(c.tokens)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )
    }
    case 'text': {
      // Block-level text, as in a tight list item
      const tx = t as Tokens.Text
      return <span key={key}>{tx.tokens ? inline(tx.tokens) : tx.text}</span>
    }
    default:
      return 'raw' in t ? <p key={key}>{t.raw}</p> : null
  }
}

function inline(tokens: readonly Token[] | undefined): ReactNode[] {
  return (tokens ?? []).map((t, key) => {
    switch (t.type) {
      case 'text': {
        const tx = t as Tokens.Text
        return tx.tokens ? <span key={key}>{inline(tx.tokens)}</span> : tx.text
      }
      case 'escape':
        return (t as Tokens.Escape).text
      case 'strong':
        return <strong key={key}>{inline((t as Tokens.Strong).tokens)}</strong>
      case 'em':
        return <em key={key}>{inline((t as Tokens.Em).tokens)}</em>
      case 'del':
        return <del key={key}>{inline((t as Tokens.Del).tokens)}</del>
      case 'codespan':
        return <code key={key}>{(t as Tokens.Codespan).text}</code>
      case 'br':
        return <br key={key} />
      case 'link': {
        const l = t as Tokens.Link
        const children = inline(l.tokens)
        return SAFE_HREF.test(l.href) ? (
          <a key={key} href={l.href} target="_blank" rel="noreferrer noopener">
            {children}
          </a>
        ) : (
          <span key={key}>{children}</span>
        )
      }
      case 'image':
        return (t as Tokens.Image).text
      default:
        return t.raw
    }
  })
}
