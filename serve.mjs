// Static server for the browser PoC. Range requests are required: unkernel reads
// drupal.ext4 lazily with HTTP Range (206 + Content-Range + ETag).
// BASE=/x serves everything under that subpath like a GitHub Pages project site.
//   /sw.js              the service worker (scope "/": every Drupal URL)
//   /_shell/unkernel/*  node_modules/unkernel/dist/*
//   /_shell/*           web/*
//   anything else       the shell page (200, like Pages' 404.html: a first visit before the service worker)
// SITE=_site serves an assembled site the way GitHub Pages does: directory index.html, a 301 from /dir to /dir/,
// 404.html with status 404, and BASE as the subpath.
import { createServer } from "node:http";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";

const PORT = Number(process.env.PORT ?? 8787);
const BASE = process.env.BASE ?? "";
const SITE = process.env.SITE; // e.g. _site
const WEB = resolve("web");
const UNKERNEL = resolve("node_modules/unkernel/dist");
const ROOT = SITE ? resolve(SITE) : undefined;
const TYPES = {
  ".html": "text/html; charset=utf-8", ".mjs": "text/javascript", ".js": "text/javascript",
  ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif", ".ico": "image/x-icon",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8", ".xml": "application/xml", ".mp4": "video/mp4",
  ".webm": "video/webm", ".pdf": "application/pdf", ".ext4": "application/octet-stream",
};

function resolveFile(pathname) {
  if (pathname === `${BASE}/sw.js`) return resolve(WEB, "sw.js");
  if (pathname.startsWith(`${BASE}/_shell/unkernel/`)) return inside(UNKERNEL, pathname.slice(`${BASE}/_shell/unkernel/`.length));
  if (pathname.startsWith(`${BASE}/_shell/`)) return inside(WEB, pathname.slice(`${BASE}/_shell/`.length) || "index.html");
  return resolve(WEB, "index.html");
}
function inside(base, rel) {
  const file = resolve(base, decodeURIComponent(rel));
  return file.startsWith(base + sep) ? file : undefined;
}

/** The file GitHub Pages would answer, or { redirect } / { notFound }. */
function siteFile(pathname) {
  if (pathname === BASE) return { redirect: `${BASE}/` };
  if (!pathname.startsWith(`${BASE}/`)) return { notFound: true };
  const rel = decodeURIComponent(pathname.slice(BASE.length));
  const path = resolve(ROOT, `.${rel}`);
  if (path !== ROOT && !path.startsWith(ROOT + sep)) return { notFound: true };
  if (rel.endsWith("/")) return { file: resolve(path, "index.html") };
  let st;
  try {
    st = statSync(path);
  } catch {}
  if (st?.isDirectory()) return { redirect: `${pathname}/` };
  if (st?.isFile()) return { file: path };
  return { notFound: true };
}

function send(req, res, file, status = 200, headers = {}) {
  let st;
  try {
    st = file && statSync(file);
  } catch {}
  if (!st?.isFile()) {
    res.writeHead(404).end("not found");
    return;
  }
  const h = {
    "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
    "Accept-Ranges": "bytes",
    "ETag": `"${st.size}-${Math.trunc(st.mtimeMs)}"`,
    "Last-Modified": st.mtime.toUTCString(),
    "Cache-Control": "no-cache",
    ...headers,
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  let start = 0;
  let end = st.size - 1;
  if (range) {
    start = range[1] === "" ? Math.max(0, st.size - Number(range[2])) : Number(range[1]);
    end = range[1] !== "" && range[2] !== "" ? Math.min(Number(range[2]), st.size - 1) : end;
    if (start > end || start >= st.size) {
      res.writeHead(416, { "Content-Range": `bytes */${st.size}` }).end();
      return;
    }
    h["Content-Range"] = `bytes ${start}-${end}/${st.size}`;
  }
  h["Content-Length"] = end - start + 1;
  res.writeHead(range ? 206 : status, h);
  if (req.method === "HEAD") res.end();
  else createReadStream(file, { start, end }).pipe(res);
}

createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (ROOT) {
    const hit = siteFile(url.pathname);
    if (hit.redirect) {
      res.writeHead(301, { Location: hit.redirect + url.search }).end();
      return;
    }
    if (!hit.notFound) {
      const headers = url.pathname === `${BASE}/sw.js` ? { "Service-Worker-Allowed": `${BASE}/` } : {};
      send(req, res, hit.file, 200, headers);
      return;
    }
    const notFound = resolve(ROOT, "404.html");
    if (existsSync(notFound)) {
      send(req, res, notFound, 404);
      return;
    }
    res.writeHead(404).end("not found");
    return;
  }

  // No published content locally: a 404 tells the shell to skip the sync.
  if (url.pathname === `${BASE}/content.json`) {
    res.writeHead(404).end("not found");
    return;
  }
  const file = resolveFile(url.pathname);
  let st;
  try {
    st = file && statSync(file);
  } catch {}
  if (!st?.isFile()) {
    res.writeHead(404).end("not found");
    return;
  }
  if (url.pathname === `${BASE}/sw.js`) {
    send(req, res, file, 200, { "Service-Worker-Allowed": `${BASE}/` });
    return;
  }
  if (extname(file) === ".html") {
    // Like the Pages workflow: shell file URLs get the base path
    const html = Buffer.from(readFileSync(file, "utf8").replaceAll('"/_shell/', `"${BASE}/_shell/`));
    res.writeHead(200, {
      "Content-Type": TYPES[".html"],
      "ETag": `"${html.length}-${Math.trunc(st.mtimeMs)}"`,
      "Last-Modified": st.mtime.toUTCString(),
      "Cache-Control": "no-cache",
      "Content-Length": html.length,
    }).end(req.method === "HEAD" ? undefined : html);
    return;
  }
  send(req, res, file);
}).listen(PORT, "127.0.0.1", () => console.log(`Drupal on unkernel (browser): http://127.0.0.1:${PORT}/`));
