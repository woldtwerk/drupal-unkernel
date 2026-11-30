// Drive the Drupal CMS web installer in Chromium and measure it.
//   node install.mjs <start url> <template> <results dir>
//   SHELL_MODE=1   the unkernel shell page (installer in its iframe); else the URL is a native PHP server
//   SERVERLOG=…    the static server's JSON lines: image requests and bytes per phase
//   RELOAD_AT=s    reload the tab s seconds after the last installer form is submitted
//   CAP_MIN=30
import { chromium } from "/tmp/claude-1000/-var-home-woldtwerk-Repositories-woldtwerk-drupal-wasm/73ca56c9-3076-48a5-84b6-df671b8bf4b2/scratchpad/pw/node_modules/playwright-core/index.mjs";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const [url, template, out] = process.argv.slice(2);
if (!out?.startsWith("/tmp/claude-1000/")) throw new Error("usage: node install.mjs <url> <template> <absolute results dir>");
const SHELL = !!process.env.SHELL_MODE;
const CAP = Number(process.env.CAP_MIN ?? 30) * 60_000;
const RELOAD_AT = process.env.RELOAD_AT ? Number(process.env.RELOAD_AT) * 1000 : null;
const SITE_NAME = "Installer spike site";
const base = new URL(url).pathname.replace(/\/$/, "");
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
mkdirSync(out, { recursive: true });
writeFileSync(`${out}/events.log`, "");

const result = { url, template, shell: SHELL, times: {}, screens: [], problems: [] };
const t0 = Date.now();
const at = () => Date.now() - t0;
const note = (s) => {
  const line = `${(at() / 1000).toFixed(1).padStart(8)} ${s}`;
  appendFileSync(`${out}/events.log`, line + "\n");
};
const save = () => writeFileSync(`${out}/result.json`, JSON.stringify(result, null, 2) + "\n");
const mark = (name) => {
  if (result.times[name] !== undefined) return;
  result.times[name] = at();
  note(`== ${name}`);
  save();
};

const profile = `${out}/chromium-profile`;
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: "/usr/bin/chromium-browser",
  args: ["--ignore-certificate-errors"],
  ignoreHTTPSErrors: true,
  viewport: { width: 1600, height: 1000 },
});
result.browser = ctx.browser()?.version();
const page = ctx.pages()[0] ?? (await ctx.newPage());

const reqs = [];
const open = new Map();
ctx.on("request", (r) => {
  const e = { method: r.method(), path: r.url().replace(/^https?:\/\/[^/]+/, ""), type: r.resourceType(), start: at() };
  if (e.path.startsWith("data:") || e.path.startsWith("blob:")) return;
  open.set(r, e);
  reqs.push(e);
});
const finished = async (r, failed) => {
  const e = open.get(r);
  if (!e) return;
  e.end = at();
  open.delete(r);
  e.status = failed ? `failed: ${r.failure()?.errorText}` : (await r.response().catch(() => null))?.status();
  if (e.path.includes("install.php") && e.type !== "stylesheet" && e.type !== "script") {
    note(`${e.method} ${e.path.slice(0, 200)} -> ${e.status} (${((e.end - e.start) / 1000).toFixed(1)} s)`);
  }
};
ctx.on("requestfinished", (r) => finished(r, false));
ctx.on("requestfailed", (r) => finished(r, true));
page.on("pageerror", (e) => { result.problems.push({ at: at(), pageerror: e.message }); note(`pageerror ${e.message}`); });
page.on("console", (m) => {
  if (m.type() === "error") { result.problems.push({ at: at(), console: m.text().slice(0, 300) }); note(`console ${m.text().slice(0, 300)}`); }
});
page.on("dialog", (d) => { note(`dialog ${d.message()}`); d.accept().catch(() => {}); });
page.on("crash", () => { result.problems.push({ at: at(), crash: true }); note("PAGE CRASHED"); });

const site = () => (SHELL ? page.frames().find((f) => f.parentFrame() === page.mainFrame()) : page.mainFrame());
const state = () => site()?.evaluate(() => {
  if (!document.body || location.href === "about:blank") return null;
  const q = (s) => document.querySelector(s);
  const install = location.pathname.endsWith("/core/install.php");
  const screen = q("input[name=site_name]") ? "name"
    : q("input[name=add_ons]") ? "template"
    : q('input[name="account[mail]"]') ? "account"
    : q("[data-drupal-progress], .progress__track") ? "batch"
    : q("input[name=driver]") ? "database"
    : q('a[href*="continue=1"]') ? "requirements"
    : install ? "other-install" : "site";
  const text = (s) => [...document.querySelectorAll(s)].map((e) => e.textContent.trim().replace(/\s+/g, " ")).filter(Boolean);
  return {
    screen, path: location.pathname + location.search, ready: document.readyState, title: document.title,
    acted: !!window.__acted, heading: text("h1, h2").join(" | ").slice(0, 200),
    messages: text(".messages, [data-drupal-progress] .error, p.error").join(" || ").slice(0, 800),
    progress: [q(".progress__percentage")?.textContent, q(".progress__label")?.textContent, q(".progress__description")?.textContent]
      .map((s) => (s ?? "").trim().replace(/\s+/g, " ")).filter(Boolean).join(" · "),
    body: screen === "site" || screen === "other-install" ? document.body.innerText.replace(/\s+/g, " ").slice(0, 400) : "",
  };
}).catch(() => null);

const shellLog = () => (SHELL ? page.textContent("#log").catch(() => "") : Promise.resolve(""));
const bootLines = async (label) => {
  const lines = (await shellLog()).split("\n").filter((l) => l.startsWith("[boot]"));
  if (lines.length) result[label] = lines;
};
const shot = (name) => page.screenshot({ path: `${out}/${name}.png` }).catch((e) => note(`screenshot ${e.message}`));
const act = async (fn) => {
  await site().evaluate(() => (window.__acted = true));
  await fn();
};
// THINK=ms: a person's pause before each submit (the shell only saves the disk after 1 s without requests).
const submit = async () => {
  await sleep(Number(process.env.THINK ?? 0));
  await site().locator("form input[type=submit], form button[type=submit]").first().click({ noWaitAfter: true, timeout: 60_000 });
};

mark("visit");
await page.goto(url, { timeout: 120_000 });

let last = "", lastProgress = "", lastShown = "", reloaded = false, errorSince = 0, stuck;
for (;;) {
  if (at() > CAP) { result.problems.push({ at: at(), cap: `still running after ${CAP / 60000} min: ${last} ${lastProgress}` }); break; }
  if (SHELL && await page.$("#boot.error").catch(() => null)) {
    result.problems.push({ at: at(), boot: await page.textContent("#boot-step") }); note("boot error"); break;
  }
  if (RELOAD_AT !== null && !reloaded && result.times.accountSubmitted && at() - result.times.accountSubmitted >= RELOAD_AT) {
    reloaded = true;
    writeFileSync(`${out}/shell-before-reload.log`, await shellLog());
    result.beforeReload = { at: at(), screen: last, progress: lastProgress, openRequests: [...open.values()].filter((e) => e.path.includes("install.php")).map((e) => ({ ...e, forMs: at() - e.start })) };
    if (SHELL) result.beforeReload.storage = await page.evaluate(() => navigator.storage.estimate()).catch(() => null);
    await shot("before-reload");
    mark("midReload");
    open.clear();
    await page.reload({ timeout: 120_000 });
    last = "";
    continue;
  }
  const s = await state();
  if (!s) { await sleep(100); continue; }
  // A failed batch step ends the run.
  if (s.screen === "batch" && /error/i.test(s.messages)) {
    errorSince ||= at();
    if (at() - errorSince > 15_000) { await shot("batch-error"); break; }
  }
  const key = `${s.screen} ${s.path}`;
  if (key !== last) {
    last = key;
    result.screens.push({ at: at(), screen: s.screen, path: s.path, title: s.title, heading: s.heading });
    note(`screen ${s.screen} ${s.path.slice(0, 160)} "${s.heading}"`);
  }
  if (s.progress && s.progress !== lastProgress) { lastProgress = s.progress; note(`progress ${s.progress}`); }
  if (s.messages && s.messages !== lastShown) { lastShown = s.messages; note(`message ${s.messages}`); result.problems.push({ at: at(), screen: s.screen, message: s.messages }); }
  if (s.screen !== "site" && s.screen !== "other-install") mark("firstInstallerScreen");
  if (s.ready === "loading" || s.acted) {
    await sleep(100);
    continue;
  }
  if (s.screen === "name") {
    mark("nameScreen");
    await bootLines("bootAtFirstScreen");
    if (SHELL) result.isolated = await page.evaluate(() => crossOriginIsolated).catch(() => null);
    await shot("1-name");
    await act(async () => { await site().locator("input[name=site_name]").fill(SITE_NAME); mark("nameSubmitted"); await submit(); });
  } else if (s.screen === "database" || s.screen === "requirements") {
    result.problems.push({ at: at(), unexpectedScreen: s.screen, heading: s.heading });
    await shot(`unexpected-${s.screen}`);
    await act(() => (s.screen === "requirements" ? site().locator('a[href*="continue=1"]').first().click({ noWaitAfter: true }) : submit()));
  } else if (s.screen === "template") {
    if (s.ready !== "complete") { await sleep(100); continue; }
    mark("templateScreen");
    result.templates = await site().evaluate(() => [...document.querySelectorAll("input[name=add_ons]")].map((i) => i.value));
    await shot("2-template");
    await act(async () => {
      await site().evaluate((t) => document.querySelector(`input[name=add_ons][value="${t}"]`).click(), template);
      await shot("2-template-chosen");
      mark("templateSubmitted");
      await submit();
    });
  } else if (s.screen === "account") {
    if (s.ready !== "complete") { await sleep(100); continue; }
    mark("accountScreen");
    await shot("3-account");
    await act(async () => {
      await site().locator('input[name="account[mail]"]').fill("admin@example.com");
      await site().locator('input[name="account[pass]"]').fill("Spike-Pass-2026!x");
      await submit();
      mark("accountSubmitted");
    });
  } else if (s.screen === "batch") {
    if (!result.times.batchScreen) { mark("batchScreen"); await shot("4-batch"); }
  } else if (s.screen === "site" && result.times.accountSubmitted) {
    mark("finishedParsed");
    if (s.ready === "complete") { mark("finishedLoaded"); result.finished = { path: s.path, title: s.title, heading: s.heading, body: s.body }; break; }
  } else if (result.times.midReload && s.ready === "complete") {
    // A dead end after the reload: a page that offers nothing to do and stays for 90 s.
    if (stuck?.key !== key) stuck = { key, since: at() };
    else if (at() - stuck.since > 90_000) {
      result.problems.push({ at: at(), deadEndAfterReload: s });
      await shot("dead-end");
      break;
    }
  }
  await sleep(100);
}
await shot("5-finished");
save();

const idle = async (quiet = 8000, cap = 300_000) => {
  const start = at();
  let since = at(), n = reqs.length;
  while (at() - start < cap) {
    // The shell's own prefetches are no browser requests: ask it.
    const inflight = SHELL ? await page.evaluate(() => window.__inflight?.() ?? 0).catch(() => 0) : 0;
    if (inflight || reqs.length !== n || [...open.values()].some((e) => at() - e.start < cap)) { n = reqs.length; since = at(); }
    if (at() - since > quiet) return since;
    await sleep(100);
  }
  return null;
};

if (result.times.finishedLoaded) {
  result.times.idleAfterFinish = await idle();
  note("idle");
  await shot("5-finished-idle");
  // First admin page.
  await site().evaluate(() => (window.__old = true));
  mark("adminRequested");
  await site().evaluate((p) => { setTimeout(() => (location.href = p)); }, `${base}/admin/content`);
  for (;;) {
    const r = await site()?.evaluate(() => (!window.__old && document.readyState !== "loading"
      ? { ready: document.readyState, title: document.title } : null)).catch(() => null);
    if (r) { mark("adminParsed"); if (r.ready === "complete") { mark("adminLoaded"); result.adminTitle = r.title; break; } }
    if (at() - result.times.adminRequested > 300_000) { result.problems.push({ at: at(), admin: "no page after 300 s" }); break; }
    await sleep(50);
  }
  await shot("6-admin");
  await idle();
}

if (SHELL) {
  await bootLines("bootLinesEnd");
  await sleep(5000); // the shell syncs the overlay 1 s after the last request
  const storage = () => page.evaluate(async () => {
    const estimate = await navigator.storage.estimate();
    const cacheSizes = {};
    for (const name of await caches.keys()) {
      const c = await caches.open(name);
      let n = 0, bytes = 0;
      for (const k of await c.keys()) { n++; bytes += (await (await c.match(k)).blob()).size; }
      cacheSizes[name] = { entries: n, bytes };
    }
    const idb = {};
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise((ok, no) => { const r = indexedDB.open(name); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
      for (const store of db.objectStoreNames) {
        idb[`${name}/${store}`] = await new Promise((ok, no) => {
          let n = 0, bytes = 0;
          const size = (v) => (v?.byteLength ?? v?.size ?? (v && typeof v === "object" ? Object.values(v).reduce((a, x) => a + size(x), 0) : 0));
          const r = db.transaction(store).objectStore(store).openCursor();
          r.onsuccess = () => { const c = r.result; if (!c) return ok({ records: n, bytes }); n++; bytes += size(c.value); c.continue(); };
          r.onerror = () => no(r.error);
        });
      }
      db.close();
    }
    return { estimate, caches: cacheSizes, indexedDB: idb };
  });
  result.storage = await storage().catch((e) => ({ error: e.message }));
  save();
  result.guest = await page.evaluate(async () => {
    const vm = window.__vm;
    if (!vm) return null;
    const run = async (s) => { const r = await vm.exec("sh", ["-c", s]); return (r.stdout + r.stderr).trim().split("\n"); };
    return {
      mem: await run("grep -E '^(MemTotal|MemAvailable)' /proc/meminfo"),
      dataKiB: await run("du -sk /data/db /data/app/web/sites/default/files /data/opcache 2>&1; df -k /data | tail -1"),
      opcacheDirs: await run("ls /data/opcache"),
      opcacheFiles: await run("find /data/opcache -name '*.bin' | wc -l"),
      opcacheNewSinceBoot: await run("find /data/opcache -name '*.bin' -newer /tmp/booted | wc -l; find /data/opcache -name '*.bin' -newer /tmp/booted -exec du -k {} + | awk '{s+=$1} END {print s+0}'"),
      opcacheNewOutsideFiles: await run("find /data/opcache -name '*.bin' -newer /tmp/booted ! -path '*/sites/default/files/*' | wc -l; find /data/opcache -name '*.bin' -newer /tmp/booted ! -path '*/sites/default/files/*' | head -8"),
      db: await run(`/opt/php/php -c /opt/php/php.ini -r '$d = new PDO("sqlite:/var/lib/drupal/drupal.sqlite"); $q = function($n) use ($d) { return unserialize($d->query("SELECT data FROM config WHERE collection = \\"\\" AND name = \\"$n\\"")->fetchColumn()); }; $e = $q("core.extension"); echo "modules=", count($e["module"]), " update=", (int) isset($e["module"]["update"]), " automated_cron=", (int) isset($e["module"]["automated_cron"]), " dblog=", (int) isset($e["module"]["dblog"]), " big_pipe=", (int) isset($e["module"]["big_pipe"]), " focal_point_css_preview=", (int) isset($e["module"]["focal_point_css_preview"]), " profile=", var_export($e["profile"] ?? null, true), " site=", $q("system.site")["name"], " pages=", $d->query("SELECT COUNT(*) FROM canvas_page")->fetchColumn();'`),
      errors: await run("dmesg | grep -iE 'out of memory|oom-kill|I/O error' | tail -5"),
    };
  }).catch((e) => ({ error: e.message }));
  save();
  if (result.times.finishedLoaded) {
    // A reload must show the installed site again.
    await sleep(3000);
    writeFileSync(`${out}/shell-install.log`, await shellLog());
    mark("reloadRequested");
    await page.reload({ timeout: 120_000 });
    for (;;) {
      const s = await state();
      if (s && s.ready !== "loading") { mark("reloadParsed"); if (s.ready === "complete") { mark("reloadLoaded"); result.afterReload = { screen: s.screen, path: s.path, title: s.title, heading: s.heading }; break; } }
      if (await page.$("#boot.error").catch(() => null)) { result.problems.push({ at: at(), reloadBoot: await page.textContent("#boot-step") }); break; }
      if (at() - result.times.reloadRequested > 400_000) { result.problems.push({ at: at(), reload: "no page after 400 s", state: s }); break; }
      await sleep(100);
    }
    await shot("7-after-reload");
    await idle();
    await bootLines("bootLinesReload");
  }
  writeFileSync(`${out}/shell.log`, await shellLog());
}
mark("end");

// Summaries.
const install = reqs.filter((e) => e.path.split("?")[0].endsWith("/core/install.php") && e.end);
result.installRequests = install.map((e) => ({ at: e.start, ms: e.end - e.start, method: e.method, status: e.status, path: e.path.replace(base, "") }));
const during = reqs.filter((e) => e.start >= (result.times.visit ?? 0) && e.start <= (result.times.finishedLoaded ?? at()));
result.failedRequests = reqs.filter((e) => String(e.status).startsWith("failed") || Number(e.status) >= 400).map((e) => ({ at: e.start, method: e.method, status: e.status, path: e.path.slice(0, 200), ms: e.end - e.start }));
result.requestCount = { untilFinished: during.length, installPhp: install.length };
result.slowest = reqs.filter((e) => e.end).sort((a, b) => (b.end - b.start) - (a.end - a.start)).slice(0, 12).map((e) => ({ at: e.start, ms: e.end - e.start, method: e.method, status: e.status, path: e.path.replace(base, "").slice(0, 160) }));
if (process.env.SERVERLOG) {
  const rows = readFileSync(process.env.SERVERLOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.t >= t0);
  const t = result.times;
  const phases = [["boot to first installer screen", t.visit, t.firstInstallerScreen], ["forms (first screen to last submit)", t.firstInstallerScreen, t.accountSubmitted],
    ["install (last submit to finished page loaded)", t.accountSubmitted, t.finishedLoaded], ["finished page to idle, admin page", t.finishedLoaded, t.reloadRequested],
    ["reload", t.reloadRequested, t.end], ["whole run", t.visit, t.end]];
  result.served = Object.fromEntries(phases.filter(([, a, b]) => a !== undefined && b !== undefined).map(([name, a, b]) => {
    const inPhase = rows.filter((r) => r.t - t0 >= a && r.t - t0 <= b);
    const img = inPhase.filter((r) => r.image);
    return [name, { imageRequests: img.length, imageMiB: +(img.reduce((s, r) => s + r.bytes, 0) / 2 ** 20).toFixed(1), otherRequests: inPhase.length - img.length, otherMiB: +(inPhase.filter((r) => !r.image).reduce((s, r) => s + r.bytes, 0) / 2 ** 20).toFixed(1) }];
  }));
}
save();
await ctx.close();
rmSync(profile, { recursive: true, force: true });
console.log(JSON.stringify({ times: result.times, finished: result.finished, problems: result.problems.length }, null, 1));
process.exit(0);
