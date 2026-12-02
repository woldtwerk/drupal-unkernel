# Plan: separate content from config, publish a static export

A config or code change builds a new image. A content change doesn't: the browser fetches it from git and imports it.
The image holds no cached content. Public pages are a Tome static export; Drupal boots only where it is needed.

## Goal: a template repository

Someone creates a repository from this one, deploys it, and is greeted by the Drupal CMS installer in the browser, minus
the removed modules (assumed: everything today's site lacks, ECA and Project Browser included, not only Easy Email, Mail
System and Scheduler).

1. A new repository has no `config/` or `content/`: CI builds an image with the code and the recipes but no database.
2. The owner installs in the browser. Until they press **Publish**, every visitor gets the installer in their own
   browser.
3. Publish commits config **and** content. CI then builds the installed image and the static site, as below.

### Installer measured (2026-11-29, command-line `drush site:install` in the guest under Node, 4 CPUs)

| Template | Guest | Native | Peak guest memory used |
| --- | --- | --- | --- |
| Mercury Demo | 247 s (266 s at 512 MiB, 275 s at 384 MiB) | 8 s | about 225 MiB |
| Starter | 213 s | 7 s | about 224 MiB |

The site grows `/data` by about 100 MiB (mostly the opcache file cache it builds); the first front page then took 41 s,
with nothing warmed.

`template-spike/` keeps the spike's reference files: the image build (`build.sh`), the shell and profile
patches and the browser driver (`install.mjs`); their paths point into the temporary scratch folder. Its `fork.py` turns
pristine copies of `drupal_cms_site_template_base`
2.2.10, `drupal_cms_starter` 2.2.10 and `mercury_demo` 1.1.1 into the fork:
`python3 -I template-spike/fork.py <recipes-dir>`. The result matches today's config apart from leftovers of removed
modules, random UUIDs, six `token` view modes and an empty recipe version. It must also install
`focal_point_css_preview`.

**Before the first Publish the installed site exists in one browser only, and any new image (a code push, an upstream
merge) drops all of it.** Keeping content exports outside the disk does not cover this.

### Web installer in a real browser (2026-11-29, headless Chromium, local HTTPS server, 4 CPUs, one run each)

| | Mercury Demo | + 30 ms per image request | Starter |
| --- | --- | --- | --- |
| First visit → first installer screen | 20 s | 28 s | 20 s |
| Last form → finished page | 436 s | 434 s | 351 s |
| First visit → finished (forms filled instantly) | 484 s | 490 s | 398 s |
| Longest single request | 68 s | 68 s | 57 s |
| Image downloaded up to the finished page | 190 MiB | 190 MiB | 176 MiB |
| Browser storage used | 256 MiB | 255 MiB | 227 MiB |

- No failed requests or timeouts. The first front page (about 24 s) is included.
- **A reload during the install broke one of two attempts** (`Config menu_link_attributes.config does not exist`); recovery
  after the error was not tried.
- **Pre-filled opcache: not worth it.** No clear speed-up (414 and 440 s) for 100–160 MiB more download. CLI-compiled
  opcache is not used by `php -S`.
- The progress bar stands still for up to 68 s; the template screen takes about 17 s to appear.
- Not measured: real Pages bandwidth, slower devices (a service worker request may be cut off after about 5 minutes),
  Firefox, Safari, mobile.
- With sign-in (de38964, from reading the code): a stored git session would log in to an uninstalled site, and the
  GitHub popup configuration turns isolation off (1 CPU).

### What the web installer needs (used in the browser test unless noted)

- The forked recipes in `drupal/recipes/` (only that directory is listed), tracked in git. Local recipes are Mercury
  Demo and Starter; Blank is only in the remote list and would have to be added.
- Core recipes, `default.settings.php` and `default.services.yml` kept in the image, and `composer.json` (recipe lookup
  needs it).
- `sites/default/site-templates.php` returning `[]`: otherwise the list is fetched from git.drupalcode.org, and a
  network request in the guest fails only after 5 s.
- A generated `settings.php`: `$databases` (skips the database screen), `config_sync_directory` (the directory must
  exist), `$settings['drupal_cms_telemetry'] = FALSE`, and a `hash_salt` generated per visitor, since the image is
  public.
- The installer installs `update` regardless (hidden checkbox, default on): in the profile's `FormHooks.php` set
  `$form['update_notifications']['enable_update_status_module']['#default_value'] = 0` (contrib: patch or fork).
- Non-English languages need a download and stop the install: English only, or ship translations.
- `finish_url: admin/dashboard/welcome` is a 404 without the dashboard module: empty it in the profile's info file, or
  add that route in our own module.
- Shell: add `install\.php` to `MUTATING` in `proxy.mjs` and to `UNSAFE` in `prefetch.mjs` (applied from code reading;
  not run without). Nothing else needed changing. Warn before a reload during the install.
- The image build drops the database requirement, module pruning and the warm-up.
- CI in a derived repository: downloads the PHP binary from this repository's release (decided 2026-11-29; a new
  repository has no release of its own). The owner enables Pages once.
- The password chosen in the installer doesn't survive a rebuild (users are exported without it), and the site e-mail
  address is part of config: replace it before committing to a public repository.

### Ready-installed sites instead of installing in the browser (tested 2026-11-30)

Idea: CI installs Starter and Mercury Demo natively and ships both; the visitor's choice switches to one and applies
their site name and account. Tested in the guest under Node (not in a browser, expect slower there), 4 CPUs, with Drush
in the test image, which ships PHP's opcache file cache for the code (no Drupal caches). The installer screens handing
over to the switch are not built or tested.

| Choice → first front page | Mercury Demo | Starter |
| --- | --- | --- |
| English | **36–38 s** (3 runs) | **31 s** (1 run) |
| English, without the opcache in the image | 55 s | 52 s |
| German added afterwards, core and contrib | **245–249 s** (3 runs) | **218 s** |
| German added afterwards, core only | 229 s | 204 s |
| For comparison: command-line install in the guest, **without** the first front page (about 41 s cold) | 247 s | 213 s |

- English, Mercury: switch (symlink) a few ms, applying name, account and keys and flushing caches 26 s (bootstrap 9 s,
  flush 11 s), first front page 11 s; then log in 7 s, first `/admin/content` 4 s.
- The German step (31 projects, 14,319 strings): install language and locale 58 s, import 55 s, translate config 78 s,
  flush 17 s. Downloading the `.po` files (2.2 MiB) is not included. A German browser install was not timed.
- The opcache adds about 110 MiB to the image; how much of it a visitor downloads is not measured.

Checks, both templates:

- The new account logs in, by name and by e-mail address; the prebuilt ones are rejected.
- Private key, cron key, hash salt and site UUID are new and differ between runs. Every other config UUID is shared by
  all visitors.
- No placeholder value left in the database or public files, also after browsing. No server errors.
- Config equals a fresh install given the same inputs, apart from random UUIDs.
- Some admin pages show a PHP deprecation from `ContentEntityBase::hasTranslation()` with verbose errors on; a fresh
  Starter install does too (Mercury not checked).
- Mercury against the web installer (English): the installer also enables `config_language_lock`; otherwise inputs, a
  few state values and one shipped-config record.

German:

- **Adding it afterwards is not the same as installing in German:** content stays marked English, English remains a
  second language under `/en`, config langcodes are mixed (294 German, 131 English), `config_language_lock` is missing,
  and some Canvas component labels differ.
- After making German the default the front page was **404** until the English path aliases were set to `und`. A native
  German web install showed a front page 404 too (seen once, cause not confirmed, not checked in the browser).
- `drush site:install --locale=de` is no baseline: it imports no translations.
- The translation file list must cover both sites (Starter's own file was missing).

A real implementation also has to:

- Restart `php -S` (0.2 s) after the switch: without it, pages still came from the previous site or were mixed.
- Hand over from the installer screens to the shell, and log the owner in (a one-time link as in `loginAs()`).
- Replace the fixed `/data/db` link in `drupal-vm.mjs` with the chosen site, remember the choice across reloads, and
  handle "nothing chosen yet".
- Keep the modules of both sites in the image (pruning uses one database), and `language`/`locale` for German.
- Empty the queue and caches in CI, and scrub free space after warming. Regenerate both keys for every visitor.

Sizes: databases 5.2 and 4.5 MB, files 13.1 MiB (Mercury) and 0.25 MiB; the test image uses 354 MiB of ext4 without the
opcache and 474 MiB with it, including Drush and the recipes a visitor image can drop.

Open: **which languages to ship ready-installed** (not tested). A German database is about 13 MiB per template after the
import and the files could be shared, so about 26 MiB per language for both templates: a few fit, all of about 107
(about 2.7 GiB, plus up to about 250 MiB of `.po` files, estimated from German) don't fit in one image. CI could build
them with the web installer (`?langcode=…`), setting the path aliases to `und` as above. Other languages would be added
at run time and still need a way to download their translations.

Not tested: browser end to end; ready-installed German; other languages; switching back or resetting; reload; Canvas
editing, uploads, mail, cron and config sync after the switch.

### Already missing in today's site

No responsive image styles exist, and 30 of 31 image media view displays hide the image (checked in the exported
config; effect on pages not checked). The base recipe's 29 styles use breakpoints `custom.sm` to `custom.xl`, which an
ECA model defines (`eca.eca.define_breakpoints`), and ECA was removed. A module named `custom` with a
`custom.breakpoints.yml` may restore them (not tested).

## Templates and languages (2026-11-29, resolved with composer, nothing installed in a guest)

**Decided (user, 2026-11-29): only Drupal CMS Starter and Mercury Demo.** No Byte, no other templates, no template
download; both are already in today's project and the removed modules stay removed. Languages are still required. The
other templates' findings below are kept for reference only.

User requirement: other languages and templates must work too. Under discussion: Mercury Demo, Starter and Byte only,
possibly prebuilt.

| | Mercury Demo, Starter, Byte | All 29 free templates (1 paid one needs a licence and a private repository) |
| --- | --- | --- |
| Today's package versions | Kept | 15 need Tagify 1.x. 27 resolve together only with older Canvas (1.12), base recipe (2.2.2) and Tagify; all 29 don't (e.g. `cafe` and `summit` need different `config_pages`) |
| Removed modules | Also trim `byte` and `drupal_cms_search` (`eca_form`, `modeler`, an ECA model, `automated_cron`, scheduler fields) | 16 templates require ECA, Easy Email and others outside the base recipe |
| Code, filtered like the image | 217 MB before trimming (today 180 MB) | 1.2 GB (650 MB of it recipes): over the GitHub Pages limit of 1 GB per site |
| Added packages | 38, many of them removed modules | 182 modules, 27 themes |

- Byte brings search and a contact form; neither works for visitors of a static export.
- Prebuild: three full images would exceed 1 GB. One image with the shared code and three ready sites (database and
  files each) should fit. Tested for Starter and Mercury Demo, see above.
- Languages: `ftp.drupal.org` allows browser requests (CORS `*`), so a network route could serve translations; Drupal's
  server pattern is an `https` constant and routes carry plain HTTP, so it needs overriding. About 107 languages, core
  file up to 2.3 MB each. Import time in the guest not measured; a prebuilt site would still import it in the browser.
- On-demand templates (not tested): drupal.org zips allow browser requests, GitHub's code downloads don't and Packagist
  sent no CORS header, so other PHP libraries would have to be in the image.

### Downloading the chosen template (dropped 2026-11-29 with the two-template decision)

- No package tool in the browser. The deploy resolves each template against today's lock and publishes a list of its
  packages (URL, checksum, install path) plus Composer's autoload data; the browser downloads, the guest unpacks.
- Measured with composer and HTTP headers, nothing installed: `byte` adds 47 packages and changes none (32 from
  ftp.drupal.org, 21.5 MB; 10 from git.drupalcode.org, byte itself 8.7 MB; 5 from GitHub). `goodwell` resolves alone
  if Tagify goes down from 2.0.6 to 1.2.55 (28 added); the download then has to replace a package in the image.
- ftp.drupal.org and git.drupalcode.org send CORS `*`. GitHub's archive redirect ends at codeload, which doesn't, so the
  deploy has to host those libraries. Anonymous rate limits of both Drupal hosts: not checked.
- Publish must also commit the template's packages (composer.json, composer.lock), or the next image can't import the
  committed config.
- A downloaded template arrives unmodified, including the removed modules it requires.
- Pun (punphp.com, v0.4.6, docs read, not run): replaces `composer install`/`require`, but "No custom installer paths,
  such as composer/installers", so Drupal's modules, themes and recipes wouldn't be placed correctly; it would need
  network access from the guest like Composer; no benchmarks published.

## Decisions

| Topic | Decision |
| --- | --- |
| Content format | **Drupal core default content** export and import (YAML). No Tome Sync |
| Tome | Only `tome_static`, to generate the static HTML |
| Content source | The git host's API, as Sveltia CMS does it; also a local folder |
| Conflicts | Git wins |
| Revisions | Wanted; every image rebuilds the history from the git log |
| Static site | Pages root or subpath; routes that need Drupal (`/user/login`, admin) boot it |
| Files | Served by `sw.js`. No Stage File Proxy, no network in the guest |
| Users | Exported, without password hashes and e-mail addresses |
| Sending edits | A **Publish** button |
| Templates | Drupal CMS Starter and Mercury Demo only |
| PHP binary | Derived repositories download it from this repository's release |

## What was tested (2026-11-29, throwaway copy, native PHP 8.5 unless noted)

| Test | Result |
| --- | --- |
| Core export of all content except users, aliases, moderation states, media icons | 1 s, 46 YAML files plus binaries |
| `site:install --existing-config`, then core import | Same pages, components, URLs, menus, files, focal points and home page text as the original (6.5 s) |
| Re-export after that import | **Identical**, so git diffs show real changes only |
| The same import without binaries | Works with warnings; re-export identical |
| Update an existing page from its file, as a new revision | Works: components and alias kept (uses a private core method) |
| Core delete in a command-line script | Core `TypeError` at shutdown. **Inside an explicit transaction released before the end: exit 0, cache invalidations recorded** |
| `drush tome:static` | 8 s, 9 pages, links carry the base path. Only the 37 image derivatives public pages use |
| Focal point preview in the browser, 4 CPUs | **92 s** for 51 previews |
| Preview with an unsaved focal point | **The file public pages use then holds the previewed crop** (4 of 5 styles tried) |
| GitHub headers (public example repository) | CORS allowed on the API and raw files; 60 API requests per hour and IP without a token |

Not tested: core import inside the guest (time, memory), history replay, revision pages in the UI, translations, GitLab
and Gitea.

## Image style preview (what fails today)

Focal Point's preview deletes every derivative of the image, then asks for all 51 focal point styles, each generated by
PHP in the guest, with the site's other requests queued behind them. The previewed crop is written to the normal
derivative path, so cancelling leaves it there.

Fix: a small module replaces the preview controller and shows the original image once per style, cropped with CSS to
the style's aspect ratio, positioned by Focal Point's own anchor calculation. No generation, no files touched.

## Files

- `sw.js` serves a published file straight from the site, without PHP.
- Drupal serves files uploaded or changed in the browser; the shell keeps a list of them for `sw.js`.
- The image ships the originals, the sync adds new ones. A changed focal point or an upload needs them for PHP to
  generate.
- A file committed to git but not yet published by CI comes from Drupal, which generates its sizes.
- The export step generates every style for every image (the loop in `install-site.sh`): the static export alone
  covers public pages only.

## Content: export and import

A small module around core's `DefaultContent` classes:

- **Export** on every insert, update and delete (core has no automatic export).
- **Users:** exported, with password and e-mail removed (core writes password hashes). Also remove `access` and
  `login`: Drupal rewrites them at login and on visits, so every Publish would commit them (not tested). Importing such
  a file must not blank an existing account's password.
- **Leave out** path aliases (they travel on each page's `path` field; stand-alone
  ones point to numeric IDs and break the import), moderation states, and generated media icons with their crops.
- **Create:** core's importer, files and crops first (otherwise Focal Point adds duplicate crops).
- **Update:** core only creates or skips. Updating uses the private `Importer::toEntity()`; a core update can break
  that, so one test covers it.
- **Delete:** ours, inside an explicit transaction (see the `TypeError` above).
- **Authors:** user files travel with the content, to keep authorship. Tested natively: users without password and e-mail
  import. In the image build (`site:install --existing-config`) the exported `admin` clashes with the account the fresh
  install creates ("username is already taken"); giving that account the file's UUID before the import fixes it, keeps
  its password, and authorship survives. The export must also mark the user 1 file, in case the owner chose another name
  in the installer (not tested).

## Content sync

- **When:** after signing in with git (token: 5000 requests per hour), or after picking a local folder. Visitors of the
  static site never call the API. The `admin` password login shows the content as of the image build.
- **What changed:** one recursive tree request lists every file's blob SHA. The browser stores the SHA it last
  synced per file and fetches only files that differ.
- **Into the guest:** the shell (which holds the token) writes the YAML files and runs the import.

| Since the last sync | Result |
| --- | --- |
| Changed in git only | Imported as a new revision |
| Changed in the browser only | Kept, waiting to be sent to git |
| Changed on both | Git wins, as a new revision on top; the browser's edit stays as the previous revision |
| Deleted in git | Deleted in the browser |

- **Sending edits:** a Publish button; the shell syncs, then commits the exported files.
- **A new image drops the saved disk**, unpublished edits included. The shell therefore keeps their exported files
  outside the disk and imports them again after such a boot.
- **Local folder:** File System Access API (Chromium; behind a flag in Brave). The shell reads from the folder and
  mirrors the exports into it; you commit with git yourself. Same rules.

## Revisions

- An update from git is saved as a new revision, with log message, time and author from the commit.
- Nodes, Canvas pages and media have revision pages. Menu links and crops are overwritten; their history is in git only.
- The export holds only the current revision, so the image build replays the git log (the checkout needs the full
  history): commit by commit, it imports the older versions of every content file that still exists, each as a revision
  with the commit's message, time and author.
- A version that no longer imports under today's config is skipped and named in the build log.
- Build time grows with the history; not measured.

## Routing on Pages

- The root serves Tome's static export; the shell moves under `_shell/`. `404.html` boots the shell, which covers a
  first visit to `/user/login` or any other route that isn't exported. Keep those routes out of the export.
- With the service worker installed: signed in to Drupal → every route goes to Drupal; otherwise the static page, and
  the shell on a 404.

## Build

```
git:      config/ (core config export)     content/ (core default content, binaries next to their YAML)
CI:       config or code changed  → image: install from config, import content (originals, no derivatives), empty content caches
          every deploy            → native site with binaries → all image derivatives + Tome static export
Pages:    static site and files at the root, drupal-<hash>.ext4
```

- No cached content in the image: after the warm-up empty `cache_page`, `cache_dynamic_page_cache`, `cache_render`,
  `cache_entity`, `cache_menu`, `cache_data`, `cache_default` and `cache_routes`; ship no derivatives. Keep container,
  bootstrap, discovery and config caches, compiled Twig and opcache. First views render cold: measure.
- Image styles: 62 of 64 convert to AVIF, which the guest lacks (it asks for `.webp`). Switch them to WebP in config.
- Check config and content for secrets and personal data before committing them.
- Delete leftovers of removed modules: Canvas components `block.views_block.publishing_content-block_scheduled` and
  `block.dashboard_placeholder`.

## Steps

The order of these steps predates the template goal and changes once the installer is measured.

0. Done (991d908, 2026-11-29): hash-named image deployed, so content deploys keep saved disks.
1. Done (fa8ce23, 2026-11-29): preview module. Browser guest: 51 previews in 1.4 s, then 0.6 s (was 92 s). → Preview in
   under 2 s; derivative files unchanged.
2. Done (a8fd77c, 2026-11-30): WebP styles, `drupal/config/` and `drupal/content/` in git, `install-site.sh` and
   `export-site.sh`. Exporting right after an install changes nothing. Compared with the recipe install, components,
   menus, aliases and media references match; only the generated video icon and its crop get new IDs. Where it differs
   from this plan:
   - No users are exported: all content belongs to user 1, which every install creates, and core references users 0
     and 1 by ID. The export warns about further users. Needed once git sign-in accounts author content (step 6).
   - Content roots are pages, nodes, menu links, files and crops. Files include two that only config refers to.
   - Import runs files, then crops, then the rest, inside one explicit transaction (the `TypeError` above).
3. Image from git, with history replayed, without derivatives and content caches. → A page edited in three commits has
   three revisions; cache tables empty; build and page times measured.
   - Partly done (2026-11-30): the pages workflow builds the image from git and reuses the deployed one while its inputs
     are unchanged. Deployed from `main`: building and uploading took under 4 minutes, a second run reused the image
     (build job 41 s), and the six public pages checked on the live site match a local build.
   - Open: history replay; derivatives and warmed caches are still in the image, as public pages need them until step 4.
4. Done: CI exports derivatives and the static site at the root; the shell sits under `_shell/`. → Public pages
   load without Drupal, `/user/login` boots it.
5. `sw.js` serves published files (see Files). → Browsing published content generates no derivative in the guest;
   a changed focal point shows the new crop.
6. Content module and shell sync. Reuses the git backends of the sign-in work (`web/git-auth.mjs`), which has to be
   committed first. → A git commit shows up after sign-in, as a new revision; a deletion leaves no stale page.
7. Send edits to git. → An edit in the browser appears as a commit; a conflict keeps both as revisions.
8. Local folder mode.
