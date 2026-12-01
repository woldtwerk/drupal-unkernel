// Warm drupal.ext4 in place (build-image.sh's last step): boot it like the browser page does and request pages
// anonymously and logged in, so Drupal's caches, compiled Twig templates and PHP's opcache file cache ship in
// the image. Not the image style derivatives: install-site.sh generates them.
//
//   node warm-image.mjs [image=web/drupal.ext4]
//   BASE_PATH=/x   warm the site under a subpath, e.g. GitHub Pages /<repo>
//   WARM_HOST=...  Host header, the deploy host: Drupal's page cache is keyed by it. A host other than this
//                  machine is taken to serve HTTPS
import { checkSupport, createKernel, openDisk } from "unkernel";
import { guestHttp, startDrupal } from "./web/drupal-vm.mjs";

const IMAGE = process.argv[2] ?? "web/drupal.ext4";
const BASE_PATH = process.env.BASE_PATH ?? "";
const HOST = process.env.WARM_HOST ?? "127.0.0.1:8787"; // default: what pnpm serve's page sends
const HTTPS = !/^(127\.0\.0\.1|localhost)(:|$)/.test(HOST);
const DB = "/var/lib/drupal/drupal.sqlite";

const support = await checkSupport();
if (!support.ok) throw new Error(`unkernel unsupported here (use Node 24+):\n${support.problems.join("\n")}`);

const vm = await createKernel({ memoryMiB: 1024, disks: [await openDisk(IMAGE)] });
await startDrupal(vm, console.log, BASE_PATH);

const run = async (args) => {
  const r = await vm.exec(args[0], args.slice(1));
  if (r.exitCode !== 0) throw new Error(`${args.join(" ")} exited ${r.exitCode}\n${r.stdout}${r.stderr}`);
  return r.stdout;
};
const php = (code) => run(["/opt/php/php", "-c", "/opt/php/php.ini", "-r", code]);
const query = (sql) => php(`(new PDO("sqlite:${DB}"))->exec("${sql}");`);
// The changes module git_content lists as unsaved. A locally built image may carry some already.
const changes = () => php(`echo json_encode((new PDO("sqlite:${DB}"))->query("SELECT name, hex(value) FROM key_value
  WHERE collection = 'git_content.changes' ORDER BY name")->fetchAll(PDO::FETCH_NUM));`);
const unsaved = await changes();

const jar = new Map();

/** One request with the cookie jar. */
async function request(method, path, form) {
  const headers = [["Host", HOST]];
  if (HTTPS) headers.push(["X-Forwarded-Proto", "https"]);
  if (jar.size) headers.push(["Cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; ")]);
  if (form) headers.push(["Content-Type", "application/x-www-form-urlencoded"]);
  const t = Date.now();
  const r = await guestHttp(vm, { method, path, headers, body: form ? new TextEncoder().encode(form.toString()) : null });
  console.log(`[warm] ${method} ${path} → ${r.status} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
  if (r.status >= 500) throw new Error(`warming ${path} failed with ${r.status}`);
  for (const [k, v] of r.headers) {
    if (!/^set-cookie$/i.test(k)) continue;
    const [pair] = v.split(";");
    const eq = pair.indexOf("=");
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (value === "deleted") jar.delete(name);
    else jar.set(name, value);
  }
  const location = r.headers.find(([k]) => k.toLowerCase() === "location")?.[1];
  return { status: r.status, location, text: new TextDecoder().decode(r.body) };
}
const get = (path) => request("GET", `${BASE_PATH}${path}`);

await get("/");
const login = await get("/user/login");
const form = new URLSearchParams({ name: "admin", pass: "admin", form_id: "user_login_form", op: "Log in" });
const buildId = login.text.match(/name="form_build_id" value="([^"]*)"/)?.[1];
if (buildId) form.set("form_build_id", buildId);
let r = await request("POST", `${BASE_PATH}/user/login`, form);
if (r.status !== 303) throw new Error(`login failed: ${r.status}`);
while (r.location) {
  const { pathname, search } = new URL(r.location, "http://x");
  r = await request("GET", pathname + search);
}
for (const path of ["/", "/admin", "/admin/content", "/admin/content/media", "/node/add", "/node/add/page",
  "/admin/structure", "/admin/config", "/admin/modules", "/admin/people", "/admin/reports/status", "/user/1/edit"]) {
  await get(path);
}
// The Canvas editor's reads for one page. GETs only: PATCH/POST would leave auto-saves in the image.
const pageId = JSON.parse((await get("/canvas/api/v0/content/canvas_page")).text).data[0].id;
await get(`/canvas/editor/canvas_page/${pageId}`);
await get("/session/token");
for (const path of ["config/component", "config/folder", "config/brand_kit/global", "settings/default-page-variant",
  "auto-saves/pending", "auto-saves/css/asset_library/global", "auto-saves/css/brand_kit/global",
  "auto-saves/js/asset_library/global", `layout/canvas_page/${pageId}`, `form/content-entity/canvas_page/${pageId}/default`]) {
  await get(`/canvas/api/v0/${path}`);
}

// Ship no login session. The login invalidated cache tags: warm the anonymous pages again.
await query("DELETE FROM sessions");
jar.clear();
await get("/");
await get("/user/login");

// Every visitor would see them as unsaved.
const after = await changes();
if (after !== unsaved) throw new Error(`warming changed the unsaved content changes:\n${unsaved}\n→ ${after}`);

// WAL mode: fold the WAL into the DB, then flush the guest's and the disk's writes to the image.
await query("PRAGMA wal_checkpoint(TRUNCATE)");
await run(["sync"]);
// Read-only closes the ext4 journal. Poweroff alone doesn't: the /app and /opt/php binds keep /data mounted.
await run(["mount", "-o", "remount,ro", "/data"]);
await vm.sync();
vm.write("poweroff\n");
setTimeout(() => process.exit(0), 3000).unref();
await vm.exited;
process.exit(0);
