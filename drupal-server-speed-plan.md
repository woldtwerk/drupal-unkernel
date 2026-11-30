# Applying the speed work to a Drupal site on a server

## Short answer

Partly. The PHP, Drupal and asset settings carry over. Most of the large gains in this project come from a cache in
the browser that is only safe because the site has one user and runs in that user's tab. Don't copy those.

**All numbers below were measured here**, with PHP in an emulated CPU (about 15–20× slower than native). On a server
the same changes will save far fewer milliseconds. None of them has been measured on a server.

## What was done, and whether it carries over

| Improvement | Effect here | On a server |
|---|---|---|
| Klaro "Process final HTML" off | ~40% of PHP time per page | Yes, after a consent test (step 2) |
| `zend.assertions = -1` | PHP ~5–30% faster | Yes, check it is set |
| Cache the status check behind `/admin/config` (`cached_requirements`) | Skips a check that takes seconds here | Yes |
| Pre-generated image styles | Avoids seconds per image on first view | Yes |
| Warmed Drupal, Twig and opcache caches | No cold first requests | Yes, as a step after each deploy |
| Unused modules removed | Not measured on its own | Yes, per site |
| Long browser caching for versioned CSS/JS | Not measured on its own | Yes, usually server configuration |
| Preloading admin pages | First view 0.7–5 s → 0.1–0.6 s | Only as a careful experiment (step 6) |
| Page cache in the browser (repeat views 0.1–0.2 s) | Largest gain | **No**: it misses other users' changes |
| Canvas: one preview request at a time, typed text shown at once | Text appears immediately | Needs a patch to Canvas; less needed with fast PHP |
| 4 CPUs and 4 `php -S` workers | Parallel requests no longer queue | Already covered by PHP-FPM |
| CSS/JS aggregation off | `/node/add` 20 s → 7 s on first visit | **No**: keep it on |
| BigPipe and Automated Cron removed | Works around `php -S` | **Keep BigPipe**; replace Automated Cron with system cron |
| Security advisories off | `/admin/config` waited 5 s without network | **No**: keep them on |
| Disk block cache, version request fix | Faster download of the disk image | No: only exists in the browser version |

Also tried and not worth it here: `opcache.validate_timestamps=0` (no gain), opcache preloading (~5%, 6.5 s slower
start). Both can behave differently on a server.

## Plan

Do the steps in order, one change per deploy, and keep a change only if the measurement improves.

### 0. Baseline

- Pick about 8 pages: front page and a content page (anonymous), content list, node edit, `/admin/config`, a save.
- Measure click to finished screen in a real browser, plus server response time. Take 5 runs and use the median.
- Profile the two slowest pages, so later steps target what is actually slow.

**Done when:** there is a table of current timings.

### 1. PHP

- Check the settings PHP-FPM really uses (not the command line): opcache on with enough memory and file slots,
  `zend.assertions = -1`, APCu available, a larger `realpath_cache_size`.
- This project's values: `php-aarch64/php.ini`.

**Verify:** the status report shows opcache enabled and not full; timings against the baseline.

### 2. Drupal settings

- Keep on: CSS/JS aggregation, Internal Page Cache, Dynamic Page Cache, BigPipe.
- Disable Automated Cron and run `drush cron` from the system scheduler.
- If Klaro is installed: turn off `klaro.settings:auto_decorate_final_html`. **This is a privacy risk.** The option
  adds consent blocking to `iframe`, `img`, `audio`, `video` and script tags that nothing else has marked. With it
  off, such third-party resources may load before consent.

**Verify:** in a private window, reject consent and check the network log for third-party requests on every page type
with embeds. Revert if anything loads that did not before.

### 3. Modules

- List enabled modules and uninstall the unused ones, then remove their packages with Composer.
- Check the uninstall on a copy first: it deletes the module's data and dependent configuration. Here, removing ECA
  also deleted 29 responsive image styles.

**Verify:** configuration export diff reviewed; key pages and forms still work.

### 4. `/admin/config`

- Copy `drupal/web/modules/custom/cached_requirements` if profiling shows the status check is slow.
- It is written for Drupal 11 and tested on 11.4 only. Trade-off: the warning on `/admin/config` is refreshed only
  when modules, entity types or fields change, or when someone opens the status report.

**Verify:** `/admin/config` timing; the status report still updates the warning.

### 5. Assets, images and warm-up

- Check the cache headers on CSS, JS and images. Drupal's `.htaccess` already sets a one-year expiry on Apache with
  `mod_expires`; nginx needs its own rule. Enable HTTP/2 and compression.
- After each deploy: generate the image styles for existing media, then request the main pages once.

**Verify:** a repeat view loads assets from the browser cache; the first request after a deploy is not an outlier.

### 6. Optional: preload pages for editors

- Browsers with the Speculation Rules API (Chromium) can fetch a link when the user hovers it.
- Exclude logout, links with a `token`, cron, batch and anything else that changes state on a GET.
- Risks: a preloaded page can be out of date, can use up a one-time status message, and adds server load.

**Verify:** test those three cases with two editors at once before enabling it for anyone.
