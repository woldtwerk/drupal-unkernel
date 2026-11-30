#!/usr/bin/env bash
# Write the site in db/drupal.sqlite back to drupal/config and drupal/content, what install-site.sh installs from.
# Drush runs natively, against a throwaway copy of the DB.
set -euo pipefail
cd "$(dirname "$0")"

[ -f db/drupal.sqlite ] || { echo "no db/drupal.sqlite: run 'pnpm install-site' first" >&2; exit 1; }

FILES=drupal/web/sites/default/files
COPY=build/export.sqlite
PHP_SAVED=build/export-php

mkdir -p build
rm -rf "$COPY"* "$PHP_SAVED"
cp db/drupal.sqlite "$COPY"
export DRUPAL_DB="../../$COPY" # read by settings.php; relative to web/: SQLite paths over 128 characters are rejected

# Native Drush compiles into files/php: set the site's aside
[ ! -d "$FILES/php" ] || mv "$FILES/php" "$PHP_SAVED"
cleanup() {
  [ ! -d "$FILES/php" ] || { chmod -R u+w "$FILES/php"; rm -rf "$FILES/php"; }
  [ ! -d "$PHP_SAVED" ] || mv "$PHP_SAVED" "$FILES/php"
  rm -f "$COPY"*
}
trap cleanup EXIT

drush() { (cd drupal/web && php -d memory_limit=1G ../vendor/drush/drush/drush.php "$@"); }
# Empty the copy's caches: the cached container holds the guest's paths. Not drush cache:rebuild: it dies at
# shutdown here.
php -r '$db = new PDO("sqlite:" . $argv[1]);
  foreach ($db->query("SELECT name FROM sqlite_master WHERE type = \"table\" AND name LIKE \"cache%\"")->fetchAll(PDO::FETCH_COLUMN) as $t) $db->exec("DELETE FROM \"$t\"");' "$COPY"
drush config:export -y
rm -f drupal/config/.htaccess
drush php:script "$PWD/export-content.php"
echo "exported: drupal/config and drupal/content"
