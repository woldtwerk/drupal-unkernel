// Shared by the browser page and the Node image test: guest setup for the
// drupal.ext4 image, and a minimal HTTP/1.0 client over vm.connect().
// (vm.fetch can't carry Cookie / Set-Cookie in browsers: forbidden headers.)

export const GUEST_PORT = 8000;
const PHP = ["/opt/php/php", "-c", "/opt/php/php.ini"];

async function sh(vm, script) {
  const r = await vm.exec("sh", ["-c", script]);
  if (r.exitCode !== 0) throw new Error(`guest: ${script}\n${r.stdout}${r.stderr}`);
  return r.stdout;
}

/** Mount the image's trees at the paths the site was installed with, start php -S (under base), wait for it. */
export async function startDrupal(vm, log = () => {}, base = "", { workers = 1 } = {}) {
  // The image (label kwdata) is mounted at /data by unkernel's init.
  await sh(vm, [
    "mountpoint -q /data || { echo 'drupal image not mounted at /data' >&2; exit 1; }",
    "mkdir -p /data/opcache",
    "mkdir -p /app /opt/php /var/lib",
    "mountpoint -q /app || mount --bind /data/app /app",
    "mountpoint -q /opt/php || mount --bind /data/php /opt/php",
    "ln -sfn /data/db /var/lib/drupal",
  ].join(" && "));
  log((await vm.exec(PHP[0], [...PHP.slice(1), "-v"])).stdout.split("\n")[0]);

  // Compiled opcodes persist in the image, so the first request after a boot doesn't recompile thousands of files.
  // Not in php.ini: run.mjs and drush.mjs use it without /data, and PHP dies on a missing directory.
  return phpServer(vm, { base, log, workers, ini: ["opcache.file_cache=/data/opcache"] });
}

/**
 * php -S in the guest, wait until it listens. Our router tells PHP when the browser page is on HTTPS (the shell
 * sends X-Forwarded-Proto): otherwise Drupal redirects to http:// URLs, which the browser blocks, e.g. after login.
 * Base "" then runs Drupal's own router; base "/x" (a subpath such as GitHub Pages' /<repo>) can't:
 * .ht.router.php forces SCRIPT_NAME=/index.php, i.e. base path "/".
 * /srv/x → /app/web, so DOCUMENT_ROOT + the request path finds real files; everything else runs index.php as /x/index.php.
 */
export async function phpServer(vm, { base = "", log = () => {}, ini = [], workers = 1 } = {}) {
  let docroot = "/app/web";
  let setup = "mkdir -p /srv";
  let route = "return require '/app/web/.ht.router.php';";
  if (base) {
    if (!/^(\/[A-Za-z0-9._-]+)+$/.test(base)) throw new Error(`bad base path: ${base}`);
    docroot = "/srv";
    setup += ` && ln -sfn /app/web /srv${base}`;
    route = `$base = '${base}';
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
if ($path !== $base . '/' && is_file($_SERVER['DOCUMENT_ROOT'] . $path)) return false;
$_SERVER['SCRIPT_FILENAME'] = $_SERVER['DOCUMENT_ROOT'] . $base . '/index.php';
$_SERVER['SCRIPT_NAME'] = $_SERVER['PHP_SELF'] = $base . '/index.php';
require $_SERVER['SCRIPT_FILENAME'];`;
  }
  const router = "/srv/.router.php";
  await sh(vm, `${setup} && cat > ${router} <<'EOF'
<?php
if (($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '') === 'https') $_SERVER['HTTPS'] = 'on';
${route}
EOF`);
  // -d: the CLI SAPI forces output_buffering=0 over php.ini; Drupal wants it on.
  const server = await vm.spawn(PHP[0], [...PHP.slice(1), "-d", "output_buffering=4096", ...ini.flatMap((e) => ["-d", e]),
    "-S", `0.0.0.0:${GUEST_PORT}`, "-t", docroot, router],
    { pty: false, cwd: "/app/web", ...(workers > 1 && { env: { PHP_CLI_SERVER_WORKERS: String(workers) } }) });
  const dec = new TextDecoder();
  server.stdout.pipeTo(new WritableStream({ write: (b) => log(dec.decode(b).trimEnd()) })).catch(() => {});
  server.stderr.pipeTo(new WritableStream({ write: (b) => log(dec.decode(b).trimEnd()) })).catch(() => {});

  for (;;) {
    try {
      await (await vm.connect(GUEST_PORT)).close();
      return server;
    } catch {
      await new Promise((ok) => setTimeout(ok, 200));
    }
  }
}

// Boots Drupal, for the scripts below.
const BOOT_PHP = String.raw`
use Drupal\Core\DrupalKernel;
use Symfony\Component\HttpFoundation\Request;

$autoloader = require '/app/web/autoload.php';
$request = Request::create('/');
$kernel = DrupalKernel::createFromRequest($request, $autoloader, 'prod');
$kernel->boot();
$kernel->preHandle($request);
`;

/** Run PHP in the booted site, input as JSON on stdin (never part of the code). */
function drupalPhp(vm, code, input, options = {}) {
  return vm.exec(PHP[0], [...PHP.slice(1), "-d", "opcache.file_cache=/data/opcache", "-r", BOOT_PHP + code],
    { cwd: "/app/web", input: JSON.stringify(input), ...options });
}

// loginAs(): find or create the account for a git host identity, give it the mapped role and print a one-time
// login path. An uncaught exception exits non-zero.
const LOGIN_PHP = String.raw`
use Drupal\user\Entity\User;

$in = json_decode(file_get_contents('php://stdin'), true, 2, JSON_THROW_ON_ERROR);
if (!in_array($in['role'], ['administrator', 'content_editor'], true)) throw new InvalidArgumentException('bad role');
// A version 5 UUID of the identity: it stays when the login is renamed.
$hash = sha1($in['host'] . ':' . $in['id']);
$uuid = sprintf('%s-%s-5%s-%x%s-%s', substr($hash, 0, 8), substr($hash, 8, 4), substr($hash, 13, 3),
  hexdec($hash[16]) & 3 | 8, substr($hash, 17, 3), substr($hash, 20, 12));
$users = \Drupal::entityTypeManager()->getStorage('user');
$found = $users->loadByProperties(['uuid' => $uuid]);
$account = reset($found) ?: User::create(['uuid' => $uuid, 'status' => 1]);
if ($account->isBlocked()) throw new RuntimeException('the account ' . $account->getAccountName() . ' is blocked');

$full = preg_replace('/[^a-z0-9@+_.-]/i', '_', $in['login'] . '@' . $in['host']);
$name = substr($full, 0, 60);
$taken = $users->getQuery()->accessCheck(false)->condition('name', $name)->condition('uuid', $uuid, '<>')->execute();
if ($taken) $name = substr($full, 0, 51) . '-' . substr($hash, 0, 8);
$account->setUsername($name);
$account->removeRole('administrator');
$account->removeRole('content_editor');
$account->addRole($in['role']);
$account->save();

// Hash what the login request will load.
$account = $users->loadUnchanged($account->id());
$time = \Drupal::time()->getCurrentTime();
echo "\n/user/reset/" . $account->id() . "/$time/" . user_pass_rehash($account, $time) . "/login\n";
`;

/** Drupal account for { host, id, login, role }: returns a one-time login path (without the base path). */
export async function loginAs(vm, { host, id, login, role }) {
  const r = await drupalPhp(vm, LOGIN_PHP, { host, id, login, role });
  // Anchored: PHP may print warnings first.
  const path = r.stdout.match(/^\/user\/reset\/\d+\/\d+\/[\w-]+\/login$/m)?.[0];
  if (r.exitCode !== 0 || !path) throw new Error(`Drupal login failed (exit ${r.exitCode})\n${r.stdout}${r.stderr}`);
  return path;
}

// Module git_content, for saving content to git.
const CHANGES_PHP = String.raw`
$out = \Drupal::service('git_content.exporter')->changes();
$out['tracked'] = (object) $out['tracked'];
echo "\ngit_content ", json_encode($out, JSON_THROW_ON_ERROR), "\n";
`;

const SAVED_PHP = String.raw`
$in = json_decode(file_get_contents('php://stdin'), true, 3, JSON_THROW_ON_ERROR);
\Drupal::service('git_content.exporter')->saved($in['files'], $in['tracked']);
echo "\ngit_content null\n";
`;

// 256 MiB: changed binaries come back base64 on stdout, over unkernel's 64 MiB default.
const MAX_OUTPUT = 256 * 1024 * 1024;

async function gitContent(vm, code, input) {
  const r = await drupalPhp(vm, code, input, { maxBuffer: MAX_OUTPUT });
  const json = r.stdout.match(/^git_content (.*)$/m)?.[1];
  if (r.exitCode !== 0 || !json) throw new Error(`git_content failed (exit ${r.exitCode})\n${r.stdout}${r.stderr}`);
  return JSON.parse(json);
}

/**
 * The content that differs from git: { files: [{ path, base, content, label, type, draft }], tracked, warnings }.
 * Paths are relative to drupal/content. base is null for a new file, content (base64) is null for a deletion.
 */
export const contentChanges = (vm) => gitContent(vm, CHANGES_PHP);

/** Record a save to git: files is { path: new blob SHA, or null if deleted }, tracked as contentChanges() gave it. */
export const contentSaved = (vm, { files, tracked }) => gitContent(vm, SAVED_PHP, { files, tracked });

// What the site published last, as this browser took it over: path -> blob SHA. No Drupal boot.
const PUBLISHED_PHP = String.raw`
$db = new PDO("sqlite:/var/lib/drupal/drupal.sqlite");
$out = [];
foreach ($db->query("SELECT name, value FROM key_value WHERE collection = 'git_content.published'") as $row) {
  $out[$row['name']] = unserialize($row['value']);
}
echo "\ngit_content ", json_encode((object) $out, JSON_THROW_ON_ERROR), "\n";
`;

/** The published map the guest recorded: { path: blob SHA }. */
export async function contentPublished(vm) {
  const r = await vm.exec(PHP[0], [...PHP.slice(1), "-r", PUBLISHED_PHP]);
  const json = r.stdout.match(/^git_content (.*)$/m)?.[1];
  if (r.exitCode !== 0 || !json) {
    throw new Error(`contentPublished failed (exit ${r.exitCode})\n${r.stdout}${r.stderr}`);
  }
  return JSON.parse(json);
}

// Module git_content's sync: import what the site published. files is path -> base64.
const SYNC_PHP = String.raw`
$in = json_decode(file_get_contents('php://stdin'), true, 3, JSON_THROW_ON_ERROR);
$files = array_map(fn ($content) => base64_decode($content, TRUE), $in['files']);
$out = \Drupal::service('git_content.sync')->sync((array) $in['published'], $files);
echo "\ngit_content ", json_encode($out, JSON_THROW_ON_ERROR), "\n";
`;

/** Import what differs from the published map: returns counts and warnings. */
export const contentSync = (vm, { published, files }) => gitContent(vm, SYNC_PHP, { published, files });

const enc = new TextEncoder();

/**
 * One HTTP/1.0 request to php -S in the guest (HTTP/1.0: no chunking, server closes when done).
 * headers: [[name, value], ...]; body: Uint8Array | null.
 * Returns { status, statusText, headers: [[name, value], ...], body: Uint8Array }.
 */
export async function guestHttp(vm, { method, path, headers, body }) {
  const conn = await vm.connect(GUEST_PORT);
  let head = `${method} ${path} HTTP/1.0\r\n`;
  for (const [k, v] of headers) head += `${k}: ${String(v).replace(/[\r\n]/g, " ")}\r\n`;
  if (body?.length || !["GET", "HEAD"].includes(method)) head += `Content-Length: ${body?.length ?? 0}\r\n`;
  head += "\r\n";

  const writer = conn.writable.getWriter();
  await writer.write(enc.encode(head));
  if (body?.length) await writer.write(body);
  await writer.close();
  const raw = new Uint8Array(await new Response(conn.readable).arrayBuffer());

  let end = -1;
  for (let i = 0; i + 3 < raw.length; i++) {
    if (raw[i] === 13 && raw[i + 1] === 10 && raw[i + 2] === 13 && raw[i + 3] === 10) { end = i; break; }
  }
  if (end < 0) throw new Error(`malformed response from guest (${raw.length} bytes)`);
  const [statusLine, ...lines] = new TextDecoder().decode(raw.subarray(0, end)).split("\r\n");
  const m = /^HTTP\/1\.\d (\d{3}) ?(.*)$/.exec(statusLine);
  if (!m) throw new Error(`bad status line from guest: ${statusLine}`);
  const respHeaders = lines.map((l) => {
    const i = l.indexOf(":");
    return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
  });
  return { status: Number(m[1]), statusText: m[2], headers: respHeaders, body: raw.subarray(end + 4) };
}
