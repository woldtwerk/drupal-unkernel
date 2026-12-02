// The root serves Tome's static export; the shell page (/_shell/index.html) boots Drupal for editors and for routes
// that were not exported. Under /_shell/ only the disk image's blocks are handled: kept across visits.
// "/" at a domain root, "/<repo>/" on GitHub Pages project sites.
const BASE = new URL(self.registration.scope).pathname;
// Not "drupal-assets-…": app.mjs deletes those. Not "drupal-disk ": app.mjs's saveJar writes the editor flag here.
const DISK_CACHE = `drupal-disk ${BASE}`;
const EDITOR_CACHE = `drupal-editor ${BASE}`;
const EDITOR_KEY = new URL(BASE + "_shell/editor", location.origin).href;
const CHUNK = 262144; // unkernel's chunk size: its requests start on a chunk boundary
const IMAGE = new URL(BASE + "_shell/drupal.ext4", location.origin).href;
// The image below BASE: drupal.ext4 on a local server, drupal-<hash of its content>.ext4 deployed (pages.yml).
const IMAGE_PATH = /^_shell\/drupal(?:-([0-9a-f]+))?\.ext4$/;
const VERSION = `${IMAGE}?version`; // the entry holding the ETag and size of the image the blocks are from
const chunkKey = (etag, i) => `${IMAGE}?chunk=${i}&etag=${encodeURIComponent(etag)}`;
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  const image = url.origin === location.origin && url.pathname.startsWith(BASE) && IMAGE_PATH.exec(url.pathname.slice(BASE.length));
  if (image && req.method === "GET" && req.headers.has("range")) {
    e.respondWith(readDisk(e, req, image[1]));
    return;
  }
  if (url.origin !== location.origin || url.pathname.startsWith(BASE + "_shell/") || url.pathname === BASE + "sw.js") return;
  if (req.mode === "navigate" && req.destination === "document" && req.method === "GET") {
    e.respondWith(navigate(req));
    return;
  }
  e.respondWith(passThrough(e, req, url));
});

// A top-level page load: editors get the shell, everyone else the static page; an unexported route (Pages' 404.html)
// boots the shell too. Redirects (/foo → /foo/) are followed by fetch().
async function navigate(req) {
  if (await editorMode()) return shellPage();
  const res = await fetch(req);
  return res.status === 404 ? shellPage() : res;
}

// Requests of a static page (its top-level client) go to the network. The shell's iframe and workers go to Drupal.
async function passThrough(e, req, url) {
  const client = e.clientId ? await self.clients.get(e.clientId) : undefined;
  if (client?.frameType === "top-level") return fetch(req);
  const shell = await shellClient();
  // No tab owns the VM: a static page's own iframe, or a worker
  if (!shell) return fetch(req);
  return fromDrupal(req, url, shell);
}

/** Whether app.mjs's cookie jar holds a Drupal session cookie: mirrored here by saveJar(). */
async function editorMode() {
  try {
    return !!(await caches.match(EDITOR_KEY, { cacheName: EDITOR_CACHE }));
  } catch {
    return false;
  }
}

// Cross-origin isolation, for the shared memory several CPUs need. credentialless: other origins' files still load.
function isolated(res) {
  const headers = new Headers(res.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "credentialless");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

async function shellPage() {
  const [page, isolate] = await Promise.all([fetch(new URL(BASE + "_shell/index.html", location.origin)), mayIsolate()]);
  return isolate ? isolated(page) : page;
}

// COOP would cut GitHub's sign-in popup off from the page (git-auth.mjs viaWorker): not isolated with that sign-in
// (github with base_url, as in app.mjs reloadIsolated), nor while git.json can't be read.
async function mayIsolate() {
  try {
    const res = await fetch(new URL(BASE + "_shell/git.json", location.origin), { cache: "no-store" });
    if (res.status === 404) return true;
    if (!res.ok) return false;
    const { name, base_url } = (await res.json()).backend;
    return !(name === "github" && base_url);
  } catch {
    return false;
  }
}

// unkernel asks the network first ("no-cache") and reads with "force-cache" after that. The cache never fails a read.
async function readDisk(e, req, hash) {
  const network = async () => {
    // Not through the browser's HTTP cache: it asks for a range with If-Range and the ETag it stored, and a server with
    // another one answers 200 with the whole image.
    const res = await fetch(req, { cache: "no-store" });
    if (!hash || res.status !== 206) return res;
    // The content's hash is the tag. Pages' own differs between its servers and changes with every deploy, and unkernel
    // refuses reads, and drops the saved changes, when the tag differs.
    const headers = new Headers(res.headers);
    headers.set("ETag", `"sha256-${hash}"`);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };
  if (req.cache !== "force-cache") {
    const res = await network();
    if (res.ok) await diskVersion(res.headers).catch(() => {});
    return res;
  }
  const hit = await fromDisk(req.headers.get("range")).catch(() => null);
  if (hit) return hit;
  const res = await network();
  if (res.status === 206) e.waitUntil(toDisk(res.clone()).catch(() => {}));
  return res;
}

// A new image has a new ETag: drop every block of the old one.
async function diskVersion(headers) {
  const etag = headers.get("etag");
  const size = /\/(\d+)$/.exec(headers.get("content-range"))?.[1];
  const old = await (await caches.open(DISK_CACHE)).match(VERSION);
  if (etag && old?.headers.get("etag") === etag) return;
  await caches.delete(DISK_CACHE);
  if (etag && size) await (await caches.open(DISK_CACHE)).put(VERSION, new Response(null, { headers: { etag, "x-size": size } }));
}

/** The 206 response for a Range header from stored blocks, or null unless all of them are there. */
async function fromDisk(range) {
  const [, start, end] = (/^bytes=(\d+)-(\d+)$/.exec(range) ?? []).map(Number);
  if (start % CHUNK !== 0) return null;
  const cache = await caches.open(DISK_CACHE);
  const version = await cache.match(VERSION);
  if (!version) return null;
  const etag = version.headers.get("etag");
  const size = Number(version.headers.get("x-size"));
  const last = Math.min(end, size - 1);
  if (!(last >= start)) return null;
  const count = Math.floor(last / CHUNK) - start / CHUNK + 1;
  const hits = await Promise.all(Array.from({ length: count }, (_, i) => cache.match(chunkKey(etag, start / CHUNK + i))));
  if (!hits.every(Boolean)) return null;
  const body = new Blob(await Promise.all(hits.map((hit) => hit.blob()))).slice(0, last - start + 1);
  if (body.size !== last - start + 1) return null;
  const headers = { "Content-Range": `bytes ${start}-${last}/${size}`, "Content-Length": String(body.size), ETag: etag };
  return new Response(body, { status: 206, headers });
}

/** Store a 206 response's whole blocks (and the image's shorter last one), if it is of the current image. */
async function toDisk(res) {
  const [, start, , size] = (/^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get("content-range")) ?? []).map(Number);
  const etag = res.headers.get("etag");
  const cache = await caches.open(DISK_CACHE);
  if (!etag || start % CHUNK !== 0 || (await cache.match(VERSION))?.headers.get("etag") !== etag) return;
  const data = new Uint8Array(await res.arrayBuffer());
  for (let at = 0; at < data.length; at += CHUNK) {
    const part = data.slice(at, at + CHUNK);
    // Cache.put refuses status 206: stored as 200.
    if (part.length === CHUNK || start + at + part.length === size) {
      await cache.put(chunkKey(etag, (start + at) / CHUNK), new Response(part));
    }
  }
}

async function fromDrupal(req, url, shell) {
  const res = isolated(await toDrupal(req, url, shell));
  // Drupal changes a stylesheet's or script's query when the file changes.
  if (res.status === 200 && url.search && /\.(css|js)$/.test(url.pathname)) {
    res.headers.set("Cache-Control", "max-age=31536000, immutable");
  }
  return res;
}

// Under COEP another origin's frame only loads as a credentialless one. Ours must not be: a credentialless frame
// has its own storage, so this worker wouldn't get its requests.
const credentiallessFrames = (html, origin) => html.replace(/<iframe\b(?:"[^"]*"|'[^']*'|[^"'>])*>/gi, (tag) => {
  const src = /\ssrc\s*=\s*["']?(https?:\/\/[^"'\s>]*)/i.exec(tag)?.[1];
  return src && !`${src}/`.startsWith(`${origin}/`) ? `${tag.slice(0, 7)} credentialless${tag.slice(7)}` : tag;
});

// Firefox leaves a frame outside this worker when its srcdoc changes after it was added (Canvas's editor preview):
// nothing it loads would reach Drupal. Putting the frame in again, in place, keeps it inside.
const IS_FIREFOX = /Firefox\//.test(navigator.userAgent);
const KEEP_SRCDOC_FRAMES = `<script>new MutationObserver((changes) => {
  for (const { target } of changes) if (target.localName === "iframe") target.parentNode?.insertBefore(target, target.nextSibling);
}).observe(document, { subtree: true, attributes: true, attributeFilter: ["srcdoc"] });</script>`;

// The tab that owns the VM: remembered by id, else found by asking every top-level tab.
let ownerId;
async function shellClient() {
  const known = ownerId && (await self.clients.get(ownerId));
  if (known) return known;
  const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const probes = all.filter((c) => c.frameType === "top-level").map((c) => new Promise((ok) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = (m) => ok(m.data ? c : null);
    setTimeout(() => ok(null), 1000);
    c.postMessage({ type: "drupal-owner?" }, [port2]);
  }));
  const found = await new Promise((ok) => {
    let left = probes.length;
    if (!left) ok(null);
    for (const p of probes) p.then((c) => (c ? ok(c) : --left || ok(null)));
  });
  ownerId = found?.id;
  return found ?? undefined;
}

async function toDrupal(req, url, shell) {
  // Static assets the shell page cached earlier (see cacheAsset in app.mjs)
  if (req.method === "GET") {
    const hit = await caches.match(url.href);
    if (hit) return hit;
  }
  const body = ["GET", "HEAD"].includes(req.method) ? null : new Uint8Array(await req.arrayBuffer());
  const { port1, port2 } = new MessageChannel();
  const reply = new Promise((ok) => (port1.onmessage = (m) => ok(m.data)));
  shell.postMessage({
    type: "drupal-http",
    method: req.method,
    path: url.pathname + url.search,
    headers: [...req.headers],
    body,
    navigate: req.mode === "navigate",
  }, [port2]);
  const r = await reply;
  const noBody = req.method === "HEAD" || [101, 103, 204, 205, 304].includes(r.status);
  const headers = new Headers(r.headers);
  let content = noBody ? null : r.body;
  if (content && /^text\/html/i.test(headers.get("content-type"))) {
    content = credentiallessFrames(new TextDecoder().decode(content), url.origin);
    // First in <head>: before any script that fills a frame.
    if (IS_FIREFOX) content = content.replace(/<head\b[^>]*>/i, (head) => head + KEEP_SRCDOC_FRAMES);
    headers.delete("content-length");
  }
  return new Response(content, { status: r.status, statusText: r.statusText, headers });
}
