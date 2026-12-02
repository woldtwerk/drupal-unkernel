#!/usr/bin/env bash
# Assemble the GitHub Pages artifact: Tome's static export at the root, the shell (Drupal in the browser) under
# _shell/ and as 404.html for routes that were not exported. Written after build-image.sh, which deletes build/.
#   BASE_PATH=/repo  the Pages subpath ("" at a domain root)
#   INPUTS=...       what the image was built from, for sw.js's image.json
set -euo pipefail
cd "$(dirname "$0")"

BASE_PATH="${BASE_PATH:-}"
[ -f static/index.html ] || { echo "no static/index.html: run 'pnpm static-site' first" >&2; exit 1; }

rm -rf _site
mkdir -p _site/_shell
# The export first, then the shell files, so an exported path can never replace them.
cp -r static/. _site/
rm -rf _site/_shell _site/sw.js _site/404.html
mkdir -p _site/_shell
find web -mindepth 1 -maxdepth 1 ! -name sw.js -exec cp -r {} _site/_shell/ \;
cp -r node_modules/unkernel/dist _site/_shell/unkernel
# The content files git holds, and their blob SHAs: a browser imports what changed since its image was built.
# Copied after the static export, which could otherwise replace them.
mkdir -p _site/_shell/content
cp -a drupal/content/. _site/_shell/content/
list=$(mktemp)
(cd drupal/content && find . -type f -print | sed 's#^\./##' | LC_ALL=C sort) > "$list"
{
  while IFS= read -r path; do
    jq -cn --arg p "$path" --arg s "$(git -C drupal/content hash-object --no-filters -- "$path")" '{($p): $s}'
  done < "$list" | jq -sc 'add // {}'
} > _site/_shell/content.json
rm -f "$list"
cp web/sw.js _site/sw.js
cp web/index.html _site/404.html
touch _site/.nojekyll
# Named after its content: sw.js tags it with that, so only a new image drops visitors' saved changes.
hash=$(sha256sum _site/_shell/drupal.ext4 | cut -c1-16)
mv _site/_shell/drupal.ext4 "_site/_shell/drupal-$hash.ext4"
echo "{\"image\":\"drupal-$hash.ext4\",\"inputs\":\"$INPUTS\"}" > _site/_shell/image.json
# Sign-in against this repository, unless a committed web/git.json says otherwise
[ -f _site/_shell/git.json ] || jq -n --arg repo "$GITHUB_REPOSITORY" \
  '{backend: {name: "github", repo: $repo}}' > _site/_shell/git.json
sed -i "s#\"/_shell/#\"${BASE_PATH}/_shell/#g" _site/404.html _site/_shell/index.html

echo "assembled _site ($(du -sh _site | cut -f1))"
