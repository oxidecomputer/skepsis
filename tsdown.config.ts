/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { defineConfig } from 'tsdown'

// Both outputs, and the chunks split from cli.js for its dynamic import of the
// server, go directly in dist/. The server's path to dist/web depends on this
// (see distDir in server/app.ts).
const common = {
  outDir: 'dist',
  clean: false,
  outExtensions: () => ({ js: '.js' }),
}

// commander requires node:process, which the bundler turns into an import.
// Importing node:process reads every property of `process`, including stdin,
// which opens stdin as a non-blocking stream and causes the TUI's synchronous
// pipe read to fail with EAGAIN. Because commander uses only the default
// export, which is the global, its import is replaced with the global
// `process`. The server's named imports stay untouched since the server never
// loads under --tui.
const processGlobal = {
  name: 'commander-process-global',
  resolveId: (id: string, importer?: string) =>
    id === 'node:process' && importer?.includes('/node_modules/commander/')
      ? '\0process'
      : null,
  load: (id: string) => (id === '\0process' ? 'export default process' : null),
}

export default defineConfig([
  {
    ...common,
    entry: ['cli.ts'],
    dts: false,
    plugins: [processGlobal],
    // Copy Pierre's per-language lexers to dist/lexers for tui/highlight.ts to
    // load on demand. Dynamic imports with runtime paths are not bundled.
    copy: [
      {
        from: [
          'node_modules/@pierre/highlights/dist/langs/*.js',
          '!node_modules/@pierre/highlights/dist/langs/*.workerd.js',
        ],
        to: 'dist/lexers',
      },
    ],
  },
  {
    ...common,
    entry: ['lib.ts'],
    dts: true,
    inputOptions: {
      // The dts build reads zod's declarations, since shared/schemas.ts
      // imports it, and warns about each CommonJS one. None of zod's types
      // end up in lib.d.ts. (Marking zod external instead leaves an
      // `import "zod"`.)
      onLog(level, log, handler) {
        if (log.plugin === 'rolldown-plugin-dts:fake-js' && log.message.includes('/zod/'))
          return
        handler(level, log)
      },
    },
  },
])
