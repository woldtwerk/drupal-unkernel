#!/usr/bin/env bash
# Build the static aarch64 PHP for the guest with static-php-cli (config: php-aarch64/craft.yml).
# The binary records the paths it is built in. Before publishing one, build somewhere that names nobody:
#   SOURCE_PATH=/tmp/spc/source BUILD_ROOT_PATH=/tmp/spc/buildroot ./build-php.sh
set -euo pipefail
cd "$(dirname "$0")"

SPC=vendor-src/static-php-cli
[ -d "$SPC" ] || git clone https://github.com/crazywhalecc/static-php-cli.git "$SPC"
composer --working-dir="$SPC" install --no-dev
(cd "$SPC" && bin/spc craft ../../php-aarch64/craft.yml)
cp "${BUILD_ROOT_PATH:-$SPC/buildroot}/bin/php" php-aarch64/php
file php-aarch64/php
