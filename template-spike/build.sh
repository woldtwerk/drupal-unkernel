#!/usr/bin/env bash
# Visitor image for the web installer (adapted from guest/build-image.sh and R/build-image.sh):
# forked recipes in recipes/, no DB, no Drush, composer.json kept, installer-ready sites/default.
set -euo pipefail
W=/tmp/claude-1000/-var-home-woldtwerk-Repositories-woldtwerk-drupal-wasm/73ca56c9-3076-48a5-84b6-df671b8bf4b2/scratchpad/installer-spike
R=/var/home/woldtwerk/Repositories/woldtwerk/drupal-wasm
cd "$W/webinst"
STAGE=$W/webinst/stage
OUT=$W/webinst/base.ext4
[ -d "$STAGE" ] && chmod -R u+w "$STAGE"; rm -rf /tmp/claude-1000/-var-home-woldtwerk-Repositories-woldtwerk-drupal-wasm/73ca56c9-3076-48a5-84b6-df671b8bf4b2/scratchpad/installer-spike/webinst/stage
mkdir -p "$STAGE/app" "$STAGE/php" "$STAGE/db"
rsync -a --exclude=/recipes_fork/ --exclude-from="$W/guest/imageignore" "$W/drupal/" "$STAGE/app/"
# The installer lists site templates found in Composer's recipe directory (recipes/).
mkdir -p "$STAGE/app/recipes"
rsync -a --exclude-from="$W/guest/imageignore" "$W/drupal/recipes_fork/" "$STAGE/app/recipes/"
# The committed module (not in-flight edits), and the base recipe installs it.
git -C "$R" archive HEAD drupal/web/modules/custom/focal_point_css_preview | tar -x --strip-components=1 -C "$STAGE/app"
sed -i 's/^  - cache_version$/  - cache_version\n  - focal_point_css_preview/' "$STAGE/app/recipes/drupal_cms_site_template_base/recipe.yml"
grep -qx '  - focal_point_css_preview' "$STAGE/app/recipes/drupal_cms_site_template_base/recipe.yml"

# Scratch-only profile patches (contrib package): don't install update, don't finish on the missing dashboard.
P=$STAGE/app/web/profiles/contrib/drupal_cms_installer
sed -i "s#^    finish_url: 'admin/dashboard/welcome'\$#    finish_url: ''#" "$P/drupal_cms_installer.info.yml"
sed -i "s#^    \$form\['update_notifications'\]\['\#access'\] = FALSE;\$#&\n    // A field without access still submits its default, which would install Update Status.\n    \$form['update_notifications']['enable_update_status_module']['\#default_value'] = 0;#" "$P/src/Hook/FormHooks.php"
grep -qx "    finish_url: ''" "$P/drupal_cms_installer.info.yml"
grep -q "enable_update_status_module'\]\['#default_value'\] = 0" "$P/src/Hook/FormHooks.php"
diff -ru --label a/drupal_cms_installer.info.yml --label b/drupal_cms_installer.info.yml "$W/drupal/web/profiles/contrib/drupal_cms_installer/drupal_cms_installer.info.yml" "$P/drupal_cms_installer.info.yml" > profile.patch || true
diff -u --label a/src/Hook/FormHooks.php --label b/src/Hook/FormHooks.php "$W/drupal/web/profiles/contrib/drupal_cms_installer/src/Hook/FormHooks.php" "$P/src/Hook/FormHooks.php" >> profile.patch || true

# Drop Composer dev packages (Drush) and rebuild the autoloader without them; composer.json stays
php -r '$j = json_decode(file_get_contents($argv[1]), true);
  foreach ($j["packages"] as $p) if (in_array($p["name"], $j["dev-package-names"])) echo dirname($argv[1]), "/", $p["install-path"], "\n";' \
  "$STAGE/app/vendor/composer/installed.json" | xargs -r rm -rf
composer --working-dir="$STAGE/app" dump-autoload --no-dev --optimize --no-scripts --quiet </dev/null

D=$STAGE/app/web/sites/default
mkdir -p "$STAGE/app/config/sync"
cp "$D/default.settings.php" "$D/settings.php"
chmod u+w "$D" "$D/settings.php"
cat >> "$D/settings.php" <<'PHP'

$databases['default']['default'] = [
  'database' => '/var/lib/drupal/drupal.sqlite',
  'prefix' => '',
  'driver' => 'sqlite',
  'namespace' => 'Drupal\\sqlite\\Driver\\Database\\sqlite',
  'autoload' => 'core/modules/sqlite/src/Driver/Database/sqlite/',
];
// With a salt and an existing sync directory the installer skips its database form.
$settings['config_sync_directory'] = '../config/sync';
// The image is public: a salt per visitor, created next to the database at the first request.
$salt = '/var/lib/drupal/hash_salt';
if (!is_file($salt)) {
  file_put_contents($salt . getmypid(), bin2hex(random_bytes(32)));
  @link($salt . getmypid(), $salt);
  unlink($salt . getmypid());
}
$settings['hash_salt'] = file_get_contents($salt);
$settings['drupal_cms_telemetry'] = FALSE;
PHP
# No list of downloadable templates: it needs the network and Composer.
printf '<?php\nreturn [];\n' > "$D/site-templates.php"

cp "$W/guest/php/php" "$W/guest/php/php.ini" "$STAGE/php/"
# build-image.sh's sizing: content + 256 MiB headroom + 160 MiB for the warm-up
SIZE_MB=$(( $(du -sm "$STAGE" | cut -f1) + 256 + 160 ))
INODES=$(( $(find "$STAGE" | wc -l) * 2 + 10000 ))
rm -f "$OUT"
mke2fs -q -t ext4 -L kwdata -b 4096 -N "$INODES" -d "$STAGE" -F "$OUT" "${SIZE_MB}M"
echo "stage: $(du -sm "$STAGE" | cut -f1) MiB, $(find "$STAGE" -type f | wc -l) files, $INODES inodes; image ${SIZE_MB} MiB, on disk $(du -m "$OUT" | cut -f1) MiB"
