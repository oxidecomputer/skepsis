/**
 * The review server: serves the diff as HTML and takes comments back.
 *
 * Routes:
 *   GET  /          the page
 *   GET  /diff      the patch as JSON
 *   POST /comment   one comment, as {"file", "line", "text"}
 *
 * Comments are kept in memory until the process exits; nothing is
 * saved, so a restart loses them. `GET /comments` lists them.
 */
import { parsePatch, type FileDiff } from "./patch.ts";

interface Comment {
  file: string;
  line: number;
  end_line?: number;
  text: string;
}

const comments: Comment[] = [];

const page = (title: string) => `<!doctype html>
<html>
  <head>
    <title>${title}</title>
    <style>
      body { font: 14px/1.4 ui-monospace, "SF Mono", monospace; }
      .add { background: #12261e; }
      .del { background: #2d1517; }
    </style>
  </head>
  <body>
    <main id="diff"></main>
    <script src="/app.js"></script>
  </body>
</html>`;

export function serve(patch: string, port = Number(process.env.PORT ?? 8080)) {
  const files: FileDiff[] = parsePatch(patch);
  return Bun.serve({
    port,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/") return new Response(page("skepsis"), { headers: { "content-type": "text/html" } });
      if (url.pathname === "/diff") return Response.json(files);
      if (url.pathname === "/comments") return Response.json(comments);
      if (url.pathname === "/comment" && req.method === "POST") {
        const c: Comment = await req.json();
        if (!c.text?.trim()) return new Response("empty comment", { status: 400 });
        comments.push(c);
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    },
  });
}
