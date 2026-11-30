#!/usr/bin/env bash
# Download the static aarch64 PHP the guest runs into php-aarch64/php, instead of building it (build-php.sh). Sites
# made from this repository get it here too. After publishing a new build, update RELEASE and SHA256.
set -euo pipefail
cd "$(dirname "$0")"

RELEASE=php-8.5.13-f56df61d
SHA256=f56df61d1521a096816f7467174271cfe72fef55114e3c36a15af30c7f9621dc
URL=${PHP_URL:-https://github.com/woldtwerk/drupal-unkernel/releases/download/$RELEASE/php}

curl -fSL --retry 3 -o php-aarch64/php.download "$URL"
echo "$SHA256  php-aarch64/php.download" | sha256sum -c
chmod +x php-aarch64/php.download
mv php-aarch64/php.download php-aarch64/php
