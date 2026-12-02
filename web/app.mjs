// Shell page: boots unkernel in this tab, mounts drupal.ext4 (lazy HTTP Range reads,
// copy-on-write overlay persisted in IndexedDB), runs php -S in the guest and
// answers the service worker's requests for Drupal URLs.
import { checkSupport, createKernel, resetHttpDisk } from "./unkernel/web.mjs";
import { contentChanges, contentSaved, guestHttp, loginAs, startDrupal } from "./drupal-vm.mjs";
import { syncContent } from "./content-sync.mjs";
import * as git from "./git-auth.mjs";
import { saveContent } from "./git-content.mjs";
import { createLivePreview } from "./live-preview.mjs";
import { createPrefetcher } from "./prefetch.mjs";
import { createProxy } from "./proxy.mjs";

// The shell is served at whatever path the visitor opened; the iframe starts there.
const START = location.pathname + location.search + location.hash;
// "" at a domain root, "/<repo>" on GitHub Pages project sites.
const BASE = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const DISK_NAME = "drupal-poc";
const JAR_KEY = "drupal-poc-cookies";
// Static assets Drupal serves are cached here and answered by sw.js without the guest.
// One cache per image version (its ETag), so a rebuilt image never serves stale files.
const ASSET_CACHE_PREFIX = "drupal-assets-";
// The editor flag sw.js reads: it can't see localStorage, and loses its globals when stopped. Not "drupal-assets-"
// (deleted on a new image) or "drupal-disk " (the image's blocks).
const EDITOR_CACHE = `drupal-editor ${BASE}/`; // sw.js's BASE keeps the trailing slash
const EDITOR_KEY = new URL(BASE + "/_shell/editor", location.origin).href;
const STATIC_ASSET = /\.(css|js|mjs|woff2?|ttf|otf|svg|png|jpe?g|gif|webp|avif|ico)$/i;
let assetCache; // Promise<Cache | null>
const LOG_LINES = 500;
// Several CPUs need shared memory, so a cross-origin isolated page (sw.js).
const cpus = crossOriginIsolated ? Math.min(4, Math.floor(navigator.hardwareConcurrency / 2)) || 1 : 1;
const RELOADED_KEY = "drupal-poc-isolate";

const $ = (id) => document.getElementById(id);
const status = (text, state = "busy") => {
  $("status").textContent = text;
  $("status").dataset.state = state;
};
// Boot overlay: pct 0–100, text also goes to the header status.
const bootStart = performance.now();
const bootClock = setInterval(() => {
  $("boot-time").textContent = `${Math.round((performance.now() - bootStart) / 1000)} s`;
}, 250);
const step = (pct, text, detail = "") => {
  if (text) status(text);
  $("boot-step").textContent = text ?? $("boot-step").textContent;
  $("boot-detail").textContent = detail;
  $("boot-fill").style.width = `${pct}%`;
  $("boot-fill").parentElement.setAttribute("aria-valuenow", Math.round(pct));
};
const MB = (n) => (n / 2 ** 20).toFixed(1);
const log = (line) => {
  if (!line) return;
  const el = $("log");
  // Capped: a growing text node is re-laid out on every request.
  const lines = (el.textContent + line + "\n").split("\n");
  el.textContent = lines.slice(-LOG_LINES - 1).join("\n");
  el.scrollTop = el.scrollHeight;
};

// --- cookies: the service worker can't see Cookie or emit Set-Cookie, so the jar lives here.
const jar = new Map(loadJar());
function loadJar() {
  try {
    return JSON.parse(localStorage.getItem(JAR_KEY) ?? "[]");
  } catch {
    return [];
  }
}
let editorWrite = Promise.resolve();
function saveJar() {
  try {
    localStorage.setItem(JAR_KEY, JSON.stringify([...jar]));
  } catch {}
  const editor = [...jar.keys()].some((name) => /^S?SESS/.test(name));
  // Writes in call order: a reload awaits the last one, and sw.js must not see an older flag.
  editorWrite = editorWrite.then(async () => {
    const cache = await caches.open(EDITOR_CACHE);
    if (editor) await cache.put(EDITOR_KEY, new Response("1"));
    else await cache.delete(EDITOR_KEY);
  }).catch(() => {});
  return editorWrite;
}
function storeCookie(setCookie) {
  const [pair, ...attrs] = setCookie.split(";");
  const eq = pair.indexOf("=");
  if (eq < 1) return;
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  const expired = attrs.some((a) => {
    const [k, v = ""] = a.trim().split("=");
    return (/^max-age$/i.test(k) && Number(v) <= 0) || (/^expires$/i.test(k) && Date.parse(v) < Date.now());
  });
  if (expired || value === "deleted") jar.delete(name);
  else jar.set(name, value);
  saveJar();
}

async function openAssetCache(image) {
  try {
    // One byte rather than HEAD: HEAD asks for the gzip variant, which Pages' CDN builds from the whole image
    // (10–20 s, and the disk's first read of the same URL waits behind it).
    const head = await fetch(image, { headers: { range: "bytes=0-0" }, cache: "no-store" });
    const name = ASSET_CACHE_PREFIX + (head.headers.get("etag") ?? "").replace(/\W/g, "");
    for (const key of await caches.keys()) if (key.startsWith(ASSET_CACHE_PREFIX) && key !== name) await caches.delete(key);
    return await caches.open(name);
  } catch (err) {
    log(`asset cache off: ${err.message}`);
    return null;
  }
}
async function clearAssetCaches() {
  for (const key of await caches.keys()) if (key.startsWith(ASSET_CACHE_PREFIX)) await caches.delete(key);
}
// Editing an image style regenerates its derivatives under the same URLs.
async function dropDerivatives() {
  const cache = await assetCache;
  for (const req of (await cache?.keys()) ?? []) if (req.url.includes("/files/styles/")) await cache.delete(req);
}
// Changed files and crops: their originals and derivatives under the old bytes.
async function dropContentAssets(paths) {
  const names = paths.filter((path) => path.startsWith("file/") && !path.endsWith(".yml")).map((path) => path.slice(5));
  const crops = paths.some((path) => path.startsWith("crop/"));
  if (!names.length && !crops) return;
  const cache = await assetCache;
  for (const req of (await cache?.keys()) ?? []) {
    const path = decodeURIComponent(new URL(req.url).pathname);
    if (path.includes("/files/") && (crops || names.some((name) => path.includes(`/${name}`)))) await cache.delete(req);
  }
}
function cacheAsset(method, path, r) {
  if (method !== "GET" || r.status !== 200 || !STATIC_ASSET.test(path.split("?")[0]) || path.startsWith(BASE + "/system/files/")) return;
  if (r.headers.some(([k, v]) => /^set-cookie$/i.test(k) || (/^cache-control$/i.test(k) && /no-store|private/i.test(v)))) return;
  const res = new Response(r.body.slice(), { status: 200, headers: r.headers.filter(([k]) => !DROP_RESPONSE.test(k)) });
  assetCache?.then((c) => c?.put(new Request(location.origin + path), res)).catch(() => {});
}

// --- VM
let vm;
let markReady;
const ready = new Promise((ok) => (markReady = ok));
let syncTimer;
let inflight = 0; // Drupal requests from the service worker not answered yet
const scheduleSync = () => {
  clearTimeout(syncTimer);
  // Only while no request runs: GETs write too (caches), and a save cut short by a reload
  // leaves a torn SQLite file in the overlay ("database disk image is malformed").
  syncTimer = setTimeout(() => (inflight ? scheduleSync() : vm.sync().catch((e) => log(`sync: ${e.message}`))), 1000);
};

const DROP_REQUEST = /^(host|cookie|connection|content-length|accept-encoding|keep-alive|transfer-encoding)$/i;
const DROP_RESPONSE = /^(set-cookie|connection|transfer-encoding|keep-alive)$/i;
// Added to every request: Drupal derives URLs and the session cookie's name from them.
const shellHeaders = () => [["Host", location.host], ...(location.protocol === "https:" ? [["X-Forwarded-Proto", "https"]] : [])];

// Page cache and write queue in front of the guest.
const proxy = createProxy({
  cookie: () => [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
  send: async (req) => {
    const r = await guestHttp(vm, req);
    for (const [k, v] of r.headers) if (/^set-cookie$/i.test(k)) storeCookie(v);
    cacheAsset(req.method, req.path, r);
    if (req.method !== "GET" && req.path.includes("/image-styles/")) await dropDerivatives().catch(() => {});
    return r;
  },
});
const preview = createLivePreview(() => $("site").contentDocument);
// Likely next pages, rendered ahead on the spare CPUs.
let navHeaders; // of the last page navigation: a prefetch needs the same proxy cache key as the click
const prefetcher = createPrefetcher({
  base: BASE,
  concurrency: cpus - 1,
  writes: proxy.writes,
  load: async (path) => {
    if (!navHeaders) return;
    const t0 = performance.now();
    inflight++;
    try {
      const r = await proxy({ method: "GET", path, headers: navHeaders, body: null });
      log(`GET ${path} → ${r.status} (${Math.round(performance.now() - t0)} ms)${r.cached ? " (cached)" : ""} (prefetch)`);
    } catch (err) {
      log(`GET ${path} failed: ${err.message} (prefetch)`);
    } finally {
      inflight--;
      scheduleSync();
    }
  },
});

// One tab owns the VM (and the IndexedDB overlay); sw.js asks which one before routing to it.
let owner = false;
navigator.serviceWorker.addEventListener("message", async (e) => {
  if (e.data?.type === "drupal-owner?") return e.ports[0].postMessage(owner);
  if (e.data?.type !== "drupal-http") return;
  const port = e.ports[0];
  const { method, path, headers, body, navigate } = e.data;
  const t0 = performance.now();
  inflight++;
  try {
    await ready;
    const h = [...headers.filter(([k]) => !DROP_REQUEST.test(k)), ...shellHeaders()];
    if (navigate) {
      prefetcher.stop();
      if (method === "GET") navHeaders = h.filter(([k]) => !/^referer$/i.test(k));
    }
    if (method === "PATCH") preview.edit(path, body);
    const r = await proxy({ method, path, headers: h, body });
    preview.response(path, r);
    const out = r.body.slice().buffer; // a copy: the cache keeps r.body
    port.postMessage({
      status: r.status,
      statusText: r.statusText,
      headers: r.headers.filter(([k]) => !DROP_RESPONSE.test(k)),
      body: out,
    }, [out]);
    log(`${method} ${path} → ${r.status} (${Math.round(performance.now() - t0)} ms)${r.cached ? " (cached)" : ""}`);
    scheduleSync();
  } catch (err) {
    log(`${method} ${path} failed: ${err.message}`);
    port.postMessage({ status: 502, statusText: "Bad Gateway", headers: [["content-type", "text/plain"]], body: `guest: ${err.message}` });
  } finally {
    inflight--;
  }
});
navigator.serviceWorker.startMessages();

// --- sign-in with the git host (git-auth.mjs); off without git.json
let auth; // git.json
let pending; // AbortController of the dialog's sign-in

function showUser(user) {
  $("user").textContent = user ? `${user.login} · ${user.role}` : "";
  delete $("user").dataset.state;
  $("sign-in").hidden = !auth || !!user;
  // Content commits are GitHub's Git Data API for now.
  $("save-git").hidden = !user || auth?.name !== "github";
  $("sign-out").hidden = !user;
}
function showAuthError(text) {
  $("user").textContent = text;
  $("user").dataset.state = "error";
}

// Sign Drupal in with a one-time login link, fetched here rather than in the iframe so the user doesn't land
// on the password form.
async function drupalLogin(identity) {
  inflight++;
  try {
    const path = BASE + (await loginAs(vm, identity));
    const old = [...jar];
    jar.clear(); // Drupal refuses the link while another user is logged in
    saveJar();
    try {
      const r = await proxy({ method: "GET", path, headers: shellHeaders(), body: null });
      const to = r.headers.find(([k]) => /^location$/i.test(k))?.[1];
      // A refused link redirects too: only success carries the token.
      if (!to?.includes("pass-reset-token=") || ![...jar.keys()].some((k) => /^S?SESS/.test(k))) {
        throw new Error(`Drupal refused the one-time login (${r.status}${to ? ` → ${to}` : ""})`);
      }
      // Render the password form it redirects to, unseen: that uses up Drupal's "set your new password" message.
      const form = new URL(to, location.origin);
      await proxy({ method: "GET", path: form.pathname + form.search, headers: shellHeaders(), body: null })
        .catch((err) => log(`sign-in: ${err.message}`));
    } catch (err) {
      jar.clear();
      for (const [k, v] of old) jar.set(k, v);
      saveJar();
      throw err;
    }
  } finally {
    await saveJar();
    inflight--;
    scheduleSync(); // loginAs writes the DB outside HTTP
  }
}

function reloadSite() {
  let path = START;
  try {
    const l = $("site").contentWindow.location;
    if (l.href !== "about:blank") path = l.pathname + l.search;
  } catch {}
  $("site").src = path;
}

// Starts with the boot: load git.json, then check who the stored session belongs to now.
async function checkSession() {
  auth = await git.loadConfig();
  const stored = git.hasSession(); // asked first: loadSession discards a session that doesn't fit
  const session = auth && git.loadSession(auth);
  // git.json changed or is gone: the session goes, and with it the Drupal login it made.
  if (stored && !session) {
    log("sign-in: stored session discarded");
    git.clearSession();
    jar.clear();
    saveJar();
  }
  if (!auth) return null;
  showUser(null);
  return session && git.identify(auth, session, (tokens) => git.saveSession(auth, { ...session, ...tokens }));
}

// Before the first page loads. Only a definitive refusal drops the stored session.
async function resumeSession(checked) {
  let identity, failure;
  try {
    identity = await checked;
    if (!identity) return;
    git.saveSession(auth, identity);
    step(70, "Signing in…");
    await drupalLogin(identity);
  } catch (err) {
    log(`sign-in: ${err.message}`);
    if (!auth) return showAuthError(err.message); // invalid git.json
    if (err.refused) {
      git.clearSession();
      failure = `Signed out: ${err.message}`;
    } else if (identity) {
      failure = err.message.split("\n")[0]; // the git host accepted, Drupal didn't
    }
    // An older Drupal session may hold another role.
    if (failure) {
      jar.clear();
      saveJar();
    }
  }
  showUser(git.loadSession(auth));
  if (failure) showAuthError(failure);
}

const busy = (on) => {
  $("auth-oauth").disabled = $("auth-submit").disabled = on;
  if (!on) $("auth-cancel").disabled = false;
};

// getTokens runs synchronously up to its first await, so an OAuth popup opens within the click.
async function signIn(getTokens) {
  pending?.abort();
  const { signal } = (pending = new AbortController());
  $("auth-error").textContent = "";
  busy(true);
  try {
    const identity = await git.identify(auth, await getTokens(signal));
    signal.throwIfAborted();
    // The Drupal login can't be called off, and a second one must not run beside it.
    $("auth-cancel").disabled = $("sign-in").disabled = true;
    await drupalLogin(identity);
    git.saveSession(auth, identity);
    showUser(identity);
    $("auth").close();
    reloadSite();
  } catch (err) {
    if (err.name === "AbortError") return;
    log(`sign-in: ${err.message}`);
    if (pending.signal === signal) $("auth-error").textContent = err.message;
  } finally {
    if (pending.signal === signal) {
      busy(false);
      $("sign-in").disabled = false;
    }
  }
}

$("sign-in").addEventListener("click", () => {
  busy(false);
  $("auth-error").textContent = "";
  $("auth-token").value = "";
  $("auth-oauth").textContent = `Sign in with ${git.BACKENDS[auth.name]}`;
  $("auth-oauth").hidden = !git.canUseOAuth(auth);
  $("auth-token-link").href = git.tokenPageURL(auth);
  $("auth").showModal();
});
$("auth-oauth").addEventListener("click", () => signIn((signal) => git.signInWithOAuth(auth, signal)));
$("auth-token-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const token = $("auth-token").value.trim();
  if (token) signIn(async () => ({ token }));
});
$("auth-cancel").addEventListener("click", () => $("auth").close());
$("auth").addEventListener("close", () => {
  $("auth-token").value = ""; // Drupal's scripts can read this page
  pending?.abort(); // Cancel or Escape
});
$("sign-out").addEventListener("click", async () => {
  git.clearSession();
  jar.clear();
  await saveJar();
  showUser(null);
  reloadSite();
});

// --- Save to git (git-content.mjs): the guest's changed content as one commit
let collecting = false; // one contentChanges() at a time
let saving = false; // Save and Close wait, Escape does not close
let saveRun = 0; // a closed dialog's collection is dropped
let saveChanges; // contentChanges() of the open dialog

// Disabled while a closed dialog's work still runs, so a click is never silently ignored.
const saveBusy = () => ($("save-git").disabled = collecting || saving);

// Calls into the guest write the overlay outside HTTP, as drupalLogin does.
async function guestCall(call) {
  inflight++;
  try {
    return await call();
  } finally {
    inflight--;
    scheduleSync();
  }
}

const saveKind = (file) => (file.base == null ? "New" : file.content == null ? "Deleted" : "Changed");

// One line per change; equal lines once (a file entity and its binary). Guest labels are untrusted.
function renderSaveList(files, prefix = "") {
  const seen = new Set();
  for (const file of files) {
    const label = file.label || file.path;
    const line = `${prefix}${saveKind(file)} ${file.type} ${label}${file.draft ? " (draft)" : ""}`;
    if (seen.has(line)) continue;
    seen.add(line);
    const li = document.createElement("li");
    li.textContent = line;
    $("save-list").append(li);
  }
}

function resetSave() {
  saveChanges = null;
  $("save-status").textContent = "";
  $("save-list").replaceChildren();
  $("save-note").textContent = "";
  $("save-error").textContent = "";
  $("save-message").value = "Update content";
  $("save-submit").disabled = true;
  $("save-close").disabled = false;
}

async function collectChanges(run) {
  collecting = true;
  saveBusy();
  try {
    // A save queued in Drupal goes in too, or it would be lost.
    while (proxy.writes() === -1) await new Promise((ok) => setTimeout(ok, 100));
    const changes = await guestCall(() => contentChanges(vm));
    if (run !== saveRun || !$("save").open) return;
    saveChanges = changes;
    const count = changes.files.length;
    $("save-status").textContent = count
      ? `${count} change${count === 1 ? "" : "s"} to save.`
      : "There is nothing to save.";
    renderSaveList(changes.files);
    const notes = [...(changes.warnings ?? [])];
    if (changes.files.some((file) => file.draft)) {
      notes.push("Drafts and unpublished content become public if the repository is public.");
    }
    $("save-note").textContent = notes.join("\n");
    if (!count) {
      // Reverted edits leave the guest's list only once it records them.
      if (changes.tracked && Object.keys(changes.tracked).length) {
        await guestCall(() => contentSaved(vm, { files: {}, tracked: changes.tracked }));
      }
      return;
    }
    $("save-submit").disabled = false;
  } finally {
    collecting = false;
    saveBusy();
  }
}

function showSaved(commit) {
  $("save-status").textContent = commit ? "Saved. " : "The repository already had these changes. ";
  if (commit) {
    const link = document.createElement("a");
    link.href = `https://github.com/${auth.repo}/commit/${commit}`;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = commit.slice(0, 7);
    $("save-status").append(link, " ");
  }
  // Without a commit nothing is deployed.
  if (commit) $("save-status").append("Visitors see it once the site has been deployed (a minute or two).");
  $("save-list").replaceChildren();
  $("save-note").textContent = "";
  saveChanges = null;
}

$("save-git").addEventListener("click", async () => {
  if (collecting || saving) return; // never two collections at once, nor one beside a save
  const run = ++saveRun;
  resetSave();
  $("save-status").textContent = "Collecting changes…";
  $("save").showModal();
  try {
    await collectChanges(run);
  } catch (err) {
    log(`save: ${err.message}`);
    if (run === saveRun && $("save").open) $("save-error").textContent = err.message;
  }
});

$("save-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (saving || !saveChanges?.files.length) return;
  const run = saveRun;
  const changes = saveChanges;
  saving = true;
  saveBusy();
  $("save-error").textContent = "";
  $("save-submit").disabled = $("save-close").disabled = true;
  try {
    // As checkSession: identify refreshes an expired token and stores the new pair right away.
    const session = auth && git.loadSession(auth);
    if (!session) throw new Error("Please sign in again.");
    const identity = await git.identify(auth, session, (tokens) => git.saveSession(auth, { ...session, ...tokens }));
    git.saveSession(auth, identity);
    const result = await saveContent(auth, { token: identity.token, defaultBranch: identity.defaultBranch },
      changes.files, $("save-message").value.trim() || "Update content");
    // A second Escape closes the dialog all the same: what was committed is recorded either way.
    const closed = () => run !== saveRun || !$("save").open;
    if (result.conflicts) {
      if (closed()) return;
      $("save-status").textContent =
        "Nothing was saved: the repository changed these since this version of the site was built.";
      $("save-list").replaceChildren();
      renderSaveList(result.conflicts, "Conflict: ");
      $("save-note").textContent = "Reload the page once the site has been rebuilt, then make the change again.";
      return;
    }
    let failure;
    try {
      // Always: saveContent saved everything, also what the head already had.
      await guestCall(() => contentSaved(vm, { files: result.saved, tracked: changes.tracked }));
    } catch (err) {
      failure = err;
      log(`save: ${failure.message}`);
    }
    if (closed()) return;
    if (failure) {
      $("save-error").textContent = `The commit exists, but the site could not record it (${failure.message}). Save again.`;
      $("save-submit").disabled = false;
      return;
    }
    showSaved(result.commit);
  } catch (err) {
    log(`save: ${err.message}`);
    if (run === saveRun && $("save").open) {
      $("save-error").textContent = err.message;
      $("save-submit").disabled = false;
    }
  } finally {
    saving = false;
    saveBusy();
    if (run === saveRun) $("save-close").disabled = false;
  }
});

$("save-close").addEventListener("click", () => $("save").close());
$("save").addEventListener("cancel", (e) => {
  if (saving) e.preventDefault(); // the commit is in flight
});
$("save").addEventListener("close", () => {
  saveRun++; // a collection still running is dropped
});

$("reset").addEventListener("click", async () => {
  if (!confirm("Discard all changes to the site (content, users, config) and start from the image?")) return;
  status("Resetting…");
  await vm?.stop().catch(() => {});
  await resetHttpDisk(DISK_NAME);
  await clearAssetCaches().catch(() => {});
  jar.clear();
  await saveJar();
  git.clearSession();
  // A reload would show the static page now: enter where the shell boots
  location.href = BASE + "/user/login";
});
$("go").addEventListener("submit", (e) => {
  e.preventDefault();
  const p = $("path").value || "/";
  $("site").src = p.startsWith(BASE + "/") ? p : BASE + p;
});
$("site").addEventListener("load", () => {
  try {
    const l = $("site").contentWindow.location;
    if (l.href === "about:blank") return;
    // Theme templates (Mercury's logo) hardcode href="/", which would leave the service worker's scope.
    if (BASE) {
      const doc = $("site").contentDocument;
      const fix = (a) => a.setAttribute("href", BASE + "/");
      doc.querySelectorAll('a[href="/"]').forEach(fix);
      doc.addEventListener("click", (e) => {
        const a = e.target.closest?.('a[href="/"]');
        if (a) fix(a);
      }, true);
    }
    $("path").value = (BASE && l.pathname.startsWith(BASE + "/") ? l.pathname.slice(BASE.length) : l.pathname) + l.search;
    history.replaceState(null, "", l.pathname + l.search + l.hash);
    prefetcher.page($("site").contentDocument);
  } catch {}
});
$("toggle-log").addEventListener("click", () => document.body.classList.toggle("show-log"));

// A first visit's shell page came from the network, without sw.js's isolation headers: load it again through the
// service worker, once. Not with GitHub's sign-in popup, which stays without them (as in sw.js mayIsolate).
async function reloadIsolated() {
  try {
    if (crossOriginIsolated) return sessionStorage.removeItem(RELOADED_KEY);
    const popupNeedsOpener = (config) => config?.name === "github" && git.canUseOAuth(config);
    if (sessionStorage.getItem(RELOADED_KEY) || (await git.loadConfig().then(popupNeedsOpener, () => true))) return;
    if (!navigator.serviceWorker.controller) {
      await new Promise((ok) => {
        navigator.serviceWorker.addEventListener("controllerchange", ok, { once: true });
        setTimeout(ok, 3000); // a Shift+Reload page never gets a controller
      });
    }
    sessionStorage.setItem(RELOADED_KEY, "1");
  } catch {
    return; // no sessionStorage: a reload could loop
  }
  location.reload();
  await new Promise(() => {});
}

// Deployed, the image is named after its content and image.json says which it is (pages.yml); a local server has the
// plain file. Never from a cache, the CDN's included (hence the query): an earlier name is a file that is gone.
async function findImage() {
  const res = await fetch(new URL(`image.json?${Date.now()}`, import.meta.url), { cache: "no-store" });
  if (!res.ok && res.status !== 404) throw new Error(`image.json: HTTP ${res.status}`);
  return new URL(res.ok ? (await res.json()).image : "drupal.ext4", import.meta.url).href;
}

// Only the current sw.js tags the image by its name: one of an earlier deploy hands over before the disk is opened, or
// the next visit would see another tag and drop the saved changes.
async function latestWorker(registration) {
  await registration.update().catch(() => {});
  const next = registration.installing ?? registration.waiting ?? registration.active;
  const { controller } = navigator.serviceWorker;
  if (!controller || controller === next) return; // no controller: reloadIsolated waits for one
  await new Promise((ok) => {
    navigator.serviceWorker.addEventListener("controllerchange", ok, { once: true });
    setTimeout(ok, 5000);
  });
}

async function boot() {
  // Existing visitors have a jar but no flag yet; sw.js reads it for the first top-level navigation.
  await saveJar();
  const support = await checkSupport();
  if (!support.ok) throw new Error(`This browser can't run unkernel:\n${support.problems.join("\n")}`);

  step(2, "Registering service worker…");
  const registration = await navigator.serviceWorker.register(BASE + "/sw.js", { scope: BASE + "/" });
  await navigator.serviceWorker.ready;
  const [image] = await Promise.all([findImage(), latestWorker(registration)]);
  await reloadIsolated();

  const t0 = performance.now();
  assetCache = openAssetCache(image);
  const checked = checkSession(); // meanwhile
  checked.catch(() => {}); // handled in resumeSession
  step(10, "Loading Linux…");
  // In a Web Worker: on this thread the CPU emulation would compete with the site's rendering
  // and with answering the service worker. The overlay is the same IndexedDB store as before.
  vm = await createKernel({
    worker: true,
    cpus,
    disks: [{ kind: "http", url: image, persist: DISK_NAME }],
    memoryMiB: 1024,
    memoryFallbackMiB: [768, 512],
    onProgress: (p) => {
      if (p.stage === "download") {
        if (p.total) step(10 + 30 * (p.loaded / p.total), "Downloading Linux…", `${MB(p.loaded)} / ${MB(p.total)} MB`);
        return;
      }
      log(`[boot] ${p.stage}`);
      const stages = { compile: [42, "Compiling Linux…"], memory: [50, "Booting Linux…"], instantiate: [52], start: [55] };
      if (stages[p.stage]) step(...stages[p.stage]);
    },
  });
  log(`[boot] kernel up in ${Math.round(performance.now() - t0)} ms, ${cpus} CPU${cpus > 1 ? "s" : ""}`);
  vm.exited.then(({ code, reason }) => status(`Linux exited (${reason ?? code})`, "error"));

  step(60, "Starting PHP…");
  await startDrupal(vm, log, BASE, { workers: cpus > 1 ? 4 : 1 });
  log(`[boot] php -S ready after ${Math.round(performance.now() - t0)} ms`);
  // A deploy publishes content beside the image: import what git changed before the first page.
  step(65, "Updating content…");
  try {
    const content = await guestCall(() => syncContent(vm));
    log(`[boot] content ${content.status}${content.status === "synced" ? ` (${content.created} new, ${content.updated} changed, ${content.deleted} deleted)` : ""}`);
    for (const warning of content.warnings ?? []) log(`content: ${warning}`);
    await dropContentAssets(content.paths ?? []);
  } catch (err) {
    log(`content: ${err.message}`);
    document.body.classList.add("show-log");
    status("Content is as of an earlier build", "error");
  }
  await resumeSession(checked);
  markReady();
  $("sign-in").disabled = false;
  $("save-git").disabled = false;

  // The first page has no measurable progress (cold PHP and Drupal caches, a minute or more):
  // creep from 75 % towards 98 % until its HTML is parsed. Not the iframe's load event: that
  // also waits for images, and every cold image style derivative takes many seconds.
  const t1 = performance.now();
  const detail = () => (inflight ? `${inflight} request${inflight > 1 ? "s" : ""} in flight` : "");
  step(75, "Loading the first page (cold caches, can take a minute or more)…", detail());
  $("site").src = START;
  const creep = setInterval(() => {
    const doc = $("site").contentDocument;
    if (doc && doc.URL !== "about:blank" && doc.readyState !== "loading") {
      clearInterval(creep);
      clearInterval(bootClock);
      step(100, "Running");
      status("Running", "ok");
      $("boot").classList.add("done");
      return;
    }
    step(75 + 23 * (1 - Math.exp(-(performance.now() - t1) / 30000)), null, detail());
  }, 250);
  addEventListener("pagehide", () => inflight || vm.sync());
}

// Hold the lock for the page's lifetime once booted; a failed boot releases it for another tab.
step(0, "Drupal is running in another tab: close it, or use that tab");
navigator.locks.request("drupal-vm", async () => {
  owner = true;
  step(0, "Loading…");
  await boot();
  await new Promise(() => {});
}).catch((err) => {
  owner = false;
  console.error(err);
  status(err.message, "error");
  clearInterval(bootClock);
  $("boot").classList.add("error");
  $("boot-step").textContent = err.message;
  log(err.stack ?? String(err));
  document.body.classList.add("show-log");
});
