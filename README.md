# Drupal CMS on unkernel (PoC)

Drupal CMS 2 (Drupal 11.4, **Mercury Demo** site template) running inside
[unkernel](https://github.com/pithings/unkernel), a Linux kernel compiled to WebAssembly, **in the browser** or
under Node. PHP 8.5 is a fully static aarch64 binary built with
[static-php-cli](https://github.com/crazywhalecc/static-php-cli): unkernel's CPU emulator (kwemu) runs aarch64
user programs, whatever the host CPU.

## Browser

```
tab: static page, or /user/login (shell, files in /_shell/)      service worker (scope /)
├─ unkernel.wasm (Linux 7.3, base shell, 1–4 CPUs) in Web Workers  unexported routes → the shell page
│  ├─ /dev/wda = drupal.ext4, label kwdata → /data                 → postMessage to the shell page
│  │    lazy HTTP Range reads, copy-on-write overlay in IndexedDB  ← status, headers, body
│  ├─ /app, /opt/php: bind mounts of /data/app, /data/php
│  └─ php -S :8000  ← raw HTTP/1.0 over vm.connect() + cookie jar, page cache, write queue and preloading in the page
├─ Cache API: static assets (css/js/fonts/images) per image ETag     cached assets are answered here, no guest
└─ <iframe src="/node/1">  the Drupal site; its URL is mirrored into the address bar
```

```sh
pnpm install           # also fetches Node 26 for the scripts (devEngines.runtime)
./fetch-php.sh         # once: download the guest's PHP into php-aarch64/ (or build it, see Rebuild PHP)
pnpm install-site      # once: native install from drupal/config + drupal/content into db/drupal.sqlite
pnpm build-image       # pack PHP + Drupal + DB into web/drupal.ext4 (sparse), warm its caches in the guest
pnpm static-site       # Tome's static HTML export into static/ (Tome is a dev dependency, not in the image)
pnpm assemble-site     # _site/: static export at the root, the shell under _shell/ and as 404.html
pnpm serve             # http://127.0.0.1:8787/  (Chromium 137+ / JSPI)
```

`install-site` installs the site from `drupal/config` and `drupal/content` (one YAML per entity, files beside them)
with the code in `drupal/`, in a throwaway copy, and keeps only the DB, `settings.php` and public files: reproducible
from a fresh clone. Every image style derivative is generated natively there (~14 MB; in the guest each takes
seconds). Image styles convert to WebP, never AVIF: the guest's GD has none.

`static-site` (Tome's `tome_static`, a Composer dev dependency) exports the installed site with a public
`BASE_URL` (`https://<owner>.github.io/<repo>`, `http://127.0.0.1:8787` by default) into `static/`, in a throwaway
copy, with Drupal-only routes (`/user/*`, `/admin*`, `/canvas*`, search) left out. `assemble-site` builds `_site/`
from it: the export at the root, the shell under `_shell/` and as `404.html`, and the content files git holds under
`_shell/content/` with their blob SHAs in `_shell/content.json`.

`pnpm export-site` writes both directories back after changes to `db/drupal.sqlite` (made under Node, see below; the
browser's stay in the browser): commit them. `install-site` replaces that DB, so unexported changes are lost. All
pages, nodes, media, files, crops, menu links, terms and redirects are exported, used or not, and the users they refer
to, with name and status only (`admin` stays referenced by ID). Uploads get unique file names, as the export puts all
files into one directory. The module `drupal/web/modules/custom/git_content` does both and tracks changes since the
install, for saving them to git from the browser (**Save to git**, below).

`install-site` and `build-image` need host `php` (pdo_sqlite), `composer`, `rsync` and `mke2fs` (e2fsprogs;
keg-only in Homebrew: add `$(brew --prefix e2fsprogs)/sbin` to `PATH`); `export-site` needs `php`. `build-image` packs
only what the site runs: files matched by `.imageignore` (tests, docs, lockfiles, dev tooling, recipes, content),
modules/themes not installed in `db/drupal.sqlite` and Composer dev packages (Drush) stay out, so the browser's Extend
page can't enable them. It then boots the image under Node and warms it in place (`warm-image.mjs`, needs
`php-aarch64/php`): anonymous and logged-in pages, so Drupal's caches, compiled Twig templates and PHP's opcache file
cache (`/data/opcache`, so a boot doesn't recompile thousands of files) ship in the image. No login session is kept.

The theme is a fork of [Mercury](https://www.drupal.org/project/mercury) 1.0.5 in `drupal/web/themes/custom/mercury`;
`drupal/composer.json` lists `drupal/mercury` under `replace`, so Composer doesn't bring a second copy. Keep
the machine name: the demo's Canvas components refer to it. After changing its CSS or the classes in its templates, run
`npm install && npm run build` in that directory and commit `build/`.

Login: `admin` / `admin` (local throwaway only). "Reset site" drops the IndexedDB overlay and cookies, then enters at
`/user/login` (the root would be the static page).
Changes (content, config, logins) persist across reloads in IndexedDB.

## Sign in with GitHub, GitLab or Gitea/Forgejo

On for the GitHub Pages deploy: without a committed `web/git.json` the workflow writes one naming its own repository,
for sign-in with a token. Locally it is off unless `web/git.json` exists. Modelled on
[Sveltia CMS](https://github.com/sveltia/sveltia-cms), with its option names: the shell asks the git host who you are
and what you may do in `repo`, then logs Drupal in as `login@host` with the matching role. The guest has no network, so
the git token never enters it. One of:

```json
{ "backend": { "name": "github", "repo": "owner/repo", "base_url": "https://sveltia-cms-auth.example.workers.dev" } }
{ "backend": { "name": "gitlab", "repo": "group/subgroup/project", "app_id": "<application ID>" } }
{ "backend": { "name": "gitea", "repo": "owner/repo", "base_url": "https://codeberg.org", "app_id": "<client ID>" } }
```

`base_url` is the authenticator Worker for GitHub (optional), the instance for GitLab (default `https://gitlab.com`)
and for Gitea/Forgejo (required). For a popup, another git host or another repository on the deployed site, commit
`web/git.json` (it holds no secrets): it replaces the generated one.

| Access to the repository | Drupal role |
| --- | --- |
| GitHub admin or maintain, GitLab project administration (Maintainer, Owner), Gitea admin | `administrator` |
| push (GitLab: Developer) | `content_editor` |
| anything else | sign-in refused |

The role is checked again whenever the page is reloaded. Changing the backend in `git.json`, or removing the file,
signs users out of the shell and Drupal on their next visit.

**OAuth** needs an app registration. For GitLab and Gitea/Forgejo the redirect URI is
`<site>/_shell/auth-callback.html`, e.g. `http://127.0.0.1:8787/_shell/auth-callback.html`.

- **GitLab:** add an application that is *not* confidential, with the `api` scope; put its ID in `app_id`.
- **Gitea/Forgejo/Codeberg:** add an OAuth2 application that is not a confidential client; put its client ID in
  `app_id`. A self-hosted instance must allow cross-origin requests from the site (`[cors]` in `app.ini`).
- **GitHub:** deploy the [sveltia-cms-auth](https://github.com/sveltia/sveltia-cms-auth) Worker and put its URL in
  `base_url`. Create a GitHub App with callback URL `<worker>/callback` and repository permission Contents: read and
  write, install it on the repository, and make it public if other users must sign in. Give the Worker the app's client
  ID and secret, and set `ALLOWED_DOMAINS` to the site's hostname.

**Token sign-in** needs no registration (without `base_url` it is GitHub's only way): paste a personal access token
(GitHub: Contents read and write; GitLab: `api`; Gitea/Forgejo: repository read and write, user read). GitHub
fine-grained tokens don't work for invited collaborators on a personal repository: use a classic token with `repo`.

**Save to git** (GitHub only for now) commits the content changed in the browser as one commit: the dialog lists new,
changed and deleted items, drafts marked, and asks for a commit message. The token needs Contents read and write.
`backend.branch` in `git.json` picks the branch (default: the repository's default branch). Canvas pages must be
published in Canvas first. If the repository changed any of the same files since this site was built, nothing is saved:
the change has to be made again once the new version arrives. Visitors see a commit after the next deploy (a minute
or two; it reuses the image) and import it when their browser next boots.

Caveats:

- Roles only shape the UI: the whole site runs in the visitor's browser. The repository permissions are the real
  protection.
- The local `admin` / `admin` password login still works.
- Tokens are kept in `localStorage`, which scripts Drupal serves can read: use a dedicated domain (all project sites of
  a `<user>.github.io` share one origin).
- Codeberg/Forgejo OAuth tokens have full access to the account, whatever scopes are requested.

## GitHub Pages

`.github/workflows/pages.yml` builds the image and deploys it on every push to `main`. In a new repository, set
Settings → Pages → Source: GitHub Actions, then run the workflow (the run of the first push fails without it). It takes
the subpath and host from the Pages settings, so project sites, user sites and custom domains need no changes; it
downloads PHP from a release of `woldtwerk/drupal-unkernel`, also in repositories made from it (`fetch-php.sh`), and
runs `install-site` and, unless the deployed image is reused, `build-image`. Then `static-site` (the installed site is
needed on every deploy) and `assemble-site`.

Visitors get Tome's static HTML at the site root. `/user/login` and every route that was not exported answer with
`404.html`, the shell, which boots Drupal in the browser as before: editors enter there. Forms and search on static
pages don't work (they need Drupal); `/user/*`, `/admin*` and `/canvas*` are never exported.

It names the image after its content, `drupal-<sha256 prefix>.ext4` (listed in `_shell/image.json`), and `sw.js`
reports that as its ETag: Pages' own ETags differ between its servers and change with every deploy, and a browser drops
the visitor's saved changes when the tag does. A new image drops them, a deploy of the same image doesn't, and two
builds never produce the same one. `image.json` therefore also records a hash of what the image was built from
(`drupal/` without `drupal/content`, the build scripts, the PHP release, unkernel, the host and subpath): while that is
unchanged, the workflow downloads the deployed image instead of building. A content-only commit therefore keeps the
image; the shell imports the changed files (`_shell/content/`, `content.json`) when it next boots, and edits saved in
the browser but not committed stay. The workflow's `rebuild` input builds a new image anyway. A tab opened before a
new image was deployed needs a reload. Other branches can run the workflow by hand: it builds, but only `main`
deploys.
Range requests and the large file on Pages are untested. Local test of a subpath:
`BASE_PATH=/drupal-unkernel pnpm build-image`, then `BASE=/drupal-unkernel pnpm serve` →
http://127.0.0.1:8787/drupal-unkernel/ (the warmed caches hold URLs for the base path they were built with, so
don't mix them). The assembled site is served like Pages with `SITE=_site`: `BASE_PATH=/drupal-unkernel pnpm
static-site && BASE_PATH=/drupal-unkernel ./assemble-site.sh`, then `BASE=/drupal-unkernel SITE=_site pnpm serve`.
The guest runs `php -S` behind a
generated router (`/srv/.router.php`): it tells PHP when the page is on HTTPS, and under a subpath it replaces
Drupal's `.ht.router.php`, which forces base path `/`.

## Node

```sh
pnpm start             # serve db/drupal.sqlite at http://127.0.0.1:8888/ (Ctrl-C saves the DB)
```

Mounts `php-aarch64/` (`./fetch-php.sh`) and `drupal/` over 9p. Needs Node 24+ (JSPI): `pnpm install` provides it via `devEngines.runtime`, whatever the system Node.

To enable a module (or a theme, with `theme:install`) whose code is in `drupal/`, stop `pnpm start` first: on Ctrl-C it
saves its own copy of the DB over `db/drupal.sqlite`, and while it runs an export misses its changes.

```sh
pnpm drush pm:install <module> -y  # Drush inside the guest against db/drupal.sqlite (saved on success)
pnpm export-site                   # write the change to drupal/config and drupal/content, then commit it
pnpm build-image                   # browsers drop their old overlay when the image changes
```

## Rebuild PHP

`build-image` and `pnpm start` need `php-aarch64/php`: `./fetch-php.sh` downloads the released binary. To build it
instead, or after changing `craft.yml`, `pnpm build-php` runs these steps:

```sh
git clone https://github.com/crazywhalecc/static-php-cli.git vendor-src/static-php-cli
cd vendor-src/static-php-cli && composer install --no-dev
bin/spc craft ../../php-aarch64/craft.yml   # PHP 8.5, SPC_TARGET=aarch64-linux-musl (zig cross-compile, ~2–6 min)
cp buildroot/bin/php ../../php-aarch64/php
```

Extensions: apcu bcmath ctype curl dom fileinfo filter gd(jpeg/webp/freetype) iconv mbstring opcache openssl
pdo_sqlite phar posix session simplexml sodium sqlite3 tokenizer xml xmlreader xmlwriter zip zlib.

`craft.yml` also tunes for the emulated CPU (`-O3`, LSE atomics, no frame pointers or stack protector) and forces
PHP's tail-call VM (`php_cv_preserve_none=yes`): configure can't run its test when cross-compiling and would fall back
to the slower CALL VM.

## Findings

- **Cookies:** a service worker can't read `Cookie` or emit `Set-Cookie`, and unkernel's `vm.fetch` drops both
  in browsers (forbidden headers). The page talks raw HTTP/1.0 to `php -S` over `vm.connect()` and keeps the jar.
- **SQLite needs real locks:** on the 9p mount it fails (`disk I/O error`); on the ext4 image it works.
  Drupal uses WAL mode, so the Node runner checkpoints before copying the DB out.
- **`output_buffering`:** the CLI SAPI (`php -S`) forces it to 0 over php.ini; set with `-d` on the command line.
- **Drupal 11.4:** core's `standard` recipe ships no content types any more; Drupal CMS site templates
  (`drupal/mercury_demo`, `drupal/drupal_cms_starter`) are composer-required recipes installed with `drush si recipes/<name>`.
- **ECA is removed** (`eca`, `modeler`, `modeler_api`; 12 Drupal CMS automations gone). In Drupal CMS, ECA's
  `define_breakpoints` model provides the `custom` breakpoint group, so uninstalling it deleted all 29 responsive
  image styles and disabled `field_media_image` on the media image displays: media images won't render in those
  displays until breakpoints and responsive styles are recreated.
- **Also removed:** Announcements, Automated Cron, Automatic Updates, Autosave Form, BigPipe, Dashboard,
  Database Logging, Symfony Mailer Lite, Drupical, Easy Email (+ Overrides and its theme), Mail System, Navigation
  Extra Tools, Package Manager, Project Browser, Redirect 404, Scheduler (+ Content Moderation Integration), SEO
  Checklist (+ Checklist API), Trash, Update Status, View Password, and jQuery UI (+ Resizable), which only Easy
  Email needed. Core modules are only uninstalled; contrib packages are `composer remove`d. Mail goes through core's
  `php_mail`. `php -S` holds the response open while Automated Cron runs (a request every 3 h hung for a minute);
  nothing runs cron by itself now (run it at `/admin/config/system/cron`).
- **Turned off:** Klaro's processing of the final HTML (it re-parses every response in PHP, ~40% of a page),
  security advisories (no network in the guest: `/admin/config` waited 5 s on the HTTP timeout) and CSS/JS
  aggregation (PHP builds each aggregate on first use and, with one `php -S` worker, queues everything behind it:
  `/node/add` took 20 s on first visit, 7 s without).
- **`/admin/config`:** core runs every status check on each load. `drupal/web/modules/custom/cached_requirements`
  caches whether any failed until modules, entity types or fields change; the status report stays live and refreshes it.
- **Focal point preview:** `drupal/web/modules/custom/focal_point_css_preview` crops the original image with CSS;
  Focal Point would generate every style for the unsaved crop, into the files public pages use.
- **ext4 image:** the Drupal CMS tree is ~51k files and directories; inode count is sized from the tree.
- **Page cache (`web/proxy.mjs`):** the shell keeps GET responses in memory, so a repeat view doesn't reach PHP.
  Anything that can change the site (POST, PATCH and DELETE except contextual links and Canvas's component form,
  links with a CSRF `token`, cron, batch, logout) empties it, as does a new cookie or a higher `X-Cache-Version` (module `cache_version`: the number of cache tag
  invalidations). Responses with a status message are never kept, entries expire after 30 minutes, and a reload
  starts empty. Cacheable reads run in parallel, a write runs without them, as before. One user and one tab only:
  changes made any other way are not seen.
- **Several CPUs:** unkernel's SMP kernel on half the machine's threads (at most 4) with 4 `php -S` workers. A single
  request is no faster; parallel ones are. It needs a cross-origin isolated page: Pages can't set headers, so `sw.js`
  adds COOP/COEP and the first visit reloads once. One CPU with GitHub popup sign-in (`github` with `base_url` in
  `git.json`: COOP breaks that popup), in browsers without COEP `credentialless`, and on the first load after a `sw.js`
  update.
- **Preloading (`web/prefetch.mjs`, needs 2+ CPUs):** after a page load the shell renders the admin menu's main pages,
  and any hovered link, into the page cache. It stops when you navigate, and after any change waits for the next page,
  so it can't use up a status message. A save can wait for the preloads already running.
- **Disk cache:** `sw.js` keeps the image blocks read so far (Cache API, per image), so later visits download
  little.
- **Canvas editing:** Canvas sends a request per typing pause without waiting, each seconds long. The shell sends one
  at a time and drops those a newer one for the same component replaces, and writes typed text straight into the
  preview until the server's render arrives (`web/live-preview.mjs`: plain text props only). `zend.assertions = -1`
  makes PHP ~5–30% faster. Page title edits, undo, redo and structural changes send the whole page and stay slow.
- **Speed (this machine, headless Chromium, freshly built image, 4 CPUs), click to finished screen:** repeat views
  0.1–0.2 s. First view of a preloaded admin page 0.1–0.6 s (0.7–5 s without preloading). Right after a save
  1.3–1.6 s, a few seconds later usually 0.2–0.5 s. `/admin/config` ~1.5 s every time (its status message keeps it
  out of the cache). Boot to first page ~2.5 s, login ~4 s, save ~2.7 s. Canvas editor 7–12 s on first open, ~1 s
  when nothing changed; typed text appears at once, the server render ~7 s after the last key; title, undo and redo
  ~10 s per request. With the image behind a simulated Pages network (55 ms per request, 19 MB/s): first visit ~18 s
  to the first page and ~24 s for the first login, a later visit ~5 s (36 s without the disk cache). Guest PHP is
  ~15–20× slower than native, so whatever PHP has to render on click stays well above 100 ms.

## Licenses

unkernel npm package: MIT AND GPL-2.0-only (ships a Linux kernel and busybox). static-php-cli: MIT; the PHP
binary bundles PHP (PHP License) and libraries under their own licenses (`bin/spc dump-license`). Drupal, Drupal
CMS, Mercury: GPL-2.0-or-later. Get a license review before distributing the image or the page.
