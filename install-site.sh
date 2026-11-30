#!/usr/bin/env bash
# Install the site natively from drupal/config and drupal/content into db/drupal.sqlite, replacing it: changes not
# written back with ./export-site.sh are lost. Installed in a throwaway copy of drupal/, and only the DB,
# settings.php and public files are kept.
set -euo pipefail
cd "$(dirname "$0")"

WORK=build/install
GUEST_DB=/var/lib/drupal/drupal.sqlite # where run.mjs and the browser image put the DB

[ -d drupal/vendor ] || composer --working-dir=drupal install --no-interaction
[ -d "$WORK" ] && chmod -R u+w "$WORK"; rm -rf "$WORK"; mkdir -p "$WORK"
rsync -a --exclude=/web/sites/default/files/ --exclude=/web/sites/default/settings.php drupal/ "$WORK/"

drush() { (cd "$WORK/web" && php -d memory_limit=1G ../vendor/drush/drush/drush.php "$@"); }
SITE="$WORK/web/sites/default"
chmod u+w "$SITE"
mkdir -p "$SITE/files" # site:install then writes its .htaccess
cp "$SITE/default.settings.php" "$SITE/settings.php"
chmod u+w "$SITE/settings.php"
printf "\n\$settings['config_sync_directory'] = '../config';\n" >> "$SITE/settings.php"
# Relative DB path (to web/): SQLite paths over 128 characters are rejected
drush site:install --existing-config -y --db-url=sqlite://localhost/../drupal.sqlite --account-name=admin --account-pass=admin
drush php:script "$PWD/import-content.php"

# Pre-generate every image style derivative natively: in the guest each one takes seconds.
# Existing files are served directly (no itok check). Canvas's parametrized widths get the
# image_scale effect its route converter adds (ParametrizedImageStyleConverter::convert()).
# Styles in drupal/config convert to WebP, not AVIF: the guest's GD has none.
drush php:eval '
  use Drupal\canvas\Entity\ParametrizedImageStyle;
  use Drupal\canvas\Routing\ParametrizedImageStyleConverter as Widths;
  use Drupal\image\Entity\ImageStyle;
  $uris = \Drupal::database()->query("SELECT uri FROM {file_managed} WHERE filemime LIKE :img AND filemime <> :svg",
    [":img" => "image/%", ":svg" => "image/svg+xml"])->fetchCol();
  $styles = [];
  foreach (ImageStyle::loadMultiple() as $id => $style) {
    if ($id !== "canvas_parametrized_width") { $styles[] = $style; continue; }
    foreach (Widths::ALLOWED_WIDTHS as $w) {
      $s = ParametrizedImageStyle::loadWithParameters($id, ["width" => (string) $w]);
      $s->addImageEffect(["id" => "image_scale", "weight" => 0, "data" => ["width" => $w]]);
      $styles[] = $s;
    }
  }
  $n = 0;
  foreach ($styles as $s) foreach ($uris as $uri) {
    $d = $s->buildUri($uri);
    if (file_exists($d) || $s->createDerivative($uri, $d)) $n++;
    else echo "failed: ", $s->id(), " ", $uri, "\n";
  }
  echo "image derivatives: $n (", count($styles), " styles x ", count($uris), " images)\n";'

# Fold the WAL into the DB and empty the caches: they hold this throwaway copy's paths
php -r '$db = new PDO("sqlite:" . $argv[1]);
  foreach ($db->query("SELECT name FROM sqlite_master WHERE type = \"table\" AND name LIKE \"cache%\"")->fetchAll(PDO::FETCH_COLUMN) as $t) $db->exec("DELETE FROM \"$t\"");
  $db->exec("PRAGMA wal_checkpoint(TRUNCATE)");' "$WORK/drupal.sqlite"

mkdir -p db
cp "$WORK/drupal.sqlite" db/drupal.sqlite
chmod u+w drupal/web/sites/default
rm -f drupal/web/sites/default/settings.php # Drupal's status check makes it read-only
# DRUPAL_DB: export-site.sh runs Drush natively, against a copy of the DB
sed "s#'database' => '../drupal.sqlite'#'database' => getenv('DRUPAL_DB') ?: '$GUEST_DB'#" \
  "$WORK/web/sites/default/settings.php" > drupal/web/sites/default/settings.php
# Without php/: the compiled Twig templates are keyed to this copy's paths
rsync -a --delete --exclude=/php/ "$WORK/web/sites/default/files/" drupal/web/sites/default/files/
chmod -R u+w "$WORK"; rm -rf "$WORK"
echo "installed: db/drupal.sqlite"
