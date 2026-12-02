#!/usr/bin/env bash
# Export the installed site (db/drupal.sqlite, drupal/) to static HTML with Tome's tome_static, for the root of the
# published site. Tome is enabled only in a throwaway copy of the site: never in drupal/config or the image's DB.
#   BASE_URL=https://example.github.io/repo ./static-site.sh   the site's public URL, subpath included
set -euo pipefail
cd "$(dirname "$0")"

BASE_PATH="${BASE_PATH:-}"
BASE_URL="${BASE_URL:-http://127.0.0.1:8787${BASE_PATH}}"
BASE_URL="${BASE_URL%/}"
WORK=build/static
EXPORT="$WORK/tome-static"
OUT=static

[ -f db/drupal.sqlite ] || { echo "no db/drupal.sqlite: run 'pnpm install-site' first" >&2; exit 1; }
[ -d drupal/vendor ] || { echo "no drupal/vendor: run 'composer --working-dir=drupal install'" >&2; exit 1; }

[ -d build ] && chmod -R u+w build; rm -rf "$WORK" "$OUT"
mkdir -p "$WORK"
rsync -a drupal/ "$WORK/drupal/"
# Compiled Twig templates are keyed to the copy's paths (install-site.sh and export-site.sh do the same)
rm -rf "$WORK/drupal/web/sites/default/files/php"
# Relative DB path (to web/): SQLite paths over 128 characters are rejected
cp db/drupal.sqlite "$WORK/drupal.sqlite"
export DRUPAL_DB="../../drupal.sqlite"

SITE="$WORK/drupal/web/sites/default"
chmod u+w "$SITE/settings.php"
cat >> "$SITE/settings.php" <<EOF

// static-site.sh, the throwaway copy only: Tome writes here, and these routes need Drupal.
\$settings['tome_static_directory'] = '$PWD/$EXPORT';
\$settings['tome_static_path_exclude'] = [
  '/user', '/user/login', '/user/password', '/user/register', '/user/logout',
  '/admin', '/search', '/canvas', '/batch', '/system/files',
];
EOF

drush() { (cd "$WORK/drupal/web" && php -d memory_limit=1G ../vendor/drush/drush/drush.php "$@"); }
drush pm:install tome_static -y >/dev/null
# With it, Tome gets a redirect to the front page's alias for "/": export the page itself.
drush config:set redirect.settings route_normalizer_enabled false --input-format=yaml -y >/dev/null

# /user/*, /admin*, /canvas* and search cannot work without Drupal: keep them out of the export's path list.
PATTERN=$(php -r '$b = rtrim($argv[1], "/");
  echo "~^(?!(?:" . preg_quote($b, "~") . ")?/(user|admin|canvas|search|batch|contact|node/add)(/|$))~";' "$BASE_PATH")
LOG="$WORK/tome-static.log"
drush tome:static --uri="$BASE_URL" --path-pattern="$PATTERN" --process-count=2 --ignore-warnings --yes 2>&1 | tee "$LOG"
grep -qE '\[ERROR\]|Error when running' "$LOG" && { echo "tome:static reported errors (see above)" >&2; exit 1; }

# Tome writes under the base path (base_path() + path): lift that subtree to the root of the export.
ROOT="$EXPORT${BASE_PATH%/}"
[ -f "$ROOT/index.html" ] || { echo "tome:static exported no front page at $ROOT/index.html" >&2; exit 1; }
if [ -f "$ROOT/user/login/index.html" ]; then
  echo "tome:static exported /user/login: the shell would never boot there" >&2
  exit 1
fi
# Drupal-only trees that slipped in anyway: never publish them.
rm -rf "$ROOT/user" "$ROOT/admin" "$ROOT/canvas" "$ROOT/search"

mkdir -p "$OUT"
rsync -a --delete "$ROOT/" "$OUT/"

# Tome 1.16 misses relative imports that climb ("../../lib/x.js"): copy what the exported JS still needs.
OUT="$PWD/$OUT" WEB="$PWD/$WORK/drupal/web" php <<'PHP'
<?php
$out = getenv('OUT');
$web = getenv('WEB');
function norm(string $path): string {
  $parts = [];
  foreach (explode('/', $path) as $part) {
    if ($part === '' || $part === '.') continue;
    if ($part === '..') array_pop($parts);
    else $parts[] = $part;
  }
  return implode('/', $parts);
}
for ($added = TRUE; $added;) {
  $added = FALSE;
  $files = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($out, FilesystemIterator::SKIP_DOTS));
  foreach ($files as $file) {
    if (strtolower($file->getExtension()) !== 'js') continue;
    $relative = substr($file->getPathname(), strlen($out) + 1);
    preg_match_all('/(?:import\s*(?:[^;]*?\sfrom\s*)?|import\()\s*["\']([^"\']+)["\']/', file_get_contents($file->getPathname()), $matches);
    foreach ($matches[1] as $url) {
      if ($url[0] !== '.') continue;
      $path = norm(dirname($relative) . '/' . $url);
      if (file_exists("$out/$path") || !is_file("$web/$path")) continue;
      @mkdir(dirname("$out/$path"), 0755, TRUE);
      copy("$web/$path", "$out/$path");
      $added = TRUE;
    }
  }
}
PHP

# Theme markup (Mercury's logo) hardcodes href="/": point root-relative URLs at the site's base path.
if [ -n "$BASE_PATH" ]; then
  BASE_PATH="$BASE_PATH" OUT="$OUT" php -r '
    $base = rtrim(getenv("BASE_PATH"), "/");
    $out = getenv("OUT");
    $fix = function ($url) use ($base) {
      if ($url === "" || $url[0] !== "/" || str_starts_with($url, "//")) return $url;
      return $url === $base || str_starts_with($url, $base . "/") ? $url : $base . $url;
    };
    $files = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($out, FilesystemIterator::SKIP_DOTS));
    foreach ($files as $file) {
      if (!in_array(strtolower($file->getExtension()), ["html", "htm", "css"], TRUE)) continue;
      $s = file_get_contents($file->getPathname());
      $s = preg_replace_callback("/(\\b(?:href|src|action|poster)\\s*=\\s*[\"\x27])([^\"\x27]*)([\"\x27])/i",
        fn ($m) => $m[1] . $fix($m[2]) . $m[3], $s);
      $s = preg_replace_callback("/(\\bsrcset\\s*=\\s*[\"\x27])([^\"\x27]*)([\"\x27])/i", function ($m) use ($fix) {
        $urls = array_map(function ($part) use ($fix) {
          $bits = preg_split("/\\s+/", trim($part), 2);
          if ($bits[0] !== "") $bits[0] = $fix($bits[0]);
          return implode(" ", $bits);
        }, explode(",", $m[2]));
        return $m[1] . implode(",", $urls) . $m[3];
      }, $s);
      $s = preg_replace_callback("/url\\(\\s*([\"\x27]?)([^\"\x27)]+)\\1\\s*\\)/i",
        fn ($m) => "url(" . $m[1] . $fix($m[2]) . $m[1] . ")", $s);
      file_put_contents($file->getPathname(), $s);
    }'
fi

echo "static export: $OUT ($(find "$OUT" -type f | wc -l) files, $(du -sh "$OUT" | cut -f1))"
