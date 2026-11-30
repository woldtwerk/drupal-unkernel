# Handoff: sign-in with a git host

State on 2026-11-29: **committed as `de38964`** and pushed.

Sign in with GitHub, GitLab or Gitea/Forgejo; the user's permissions on one repository decide the Drupal role. Modelled
on [Sveltia CMS](https://github.com/sveltia/sveltia-cms) (MIT, credited in `web/git-auth.mjs`). It is a first step
towards editing in the browser and pushing to git. Nothing is pushed to git yet.

## Test status

| Check | Result on the committed code |
| --- | --- |
| Unit tests for `web/git-auth.mjs` | 21 of 21 pass |
| Browser checks (headless Chromium, mock Gitea, current local image) | all 16 pass (1–14, 5b, 10b) |
| Real GitHub, GitLab, Codeberg/Gitea, the GitHub Worker | **not tested** |
| HTTPS, GitHub Pages, Firefox, Safari, a real popup blocker, two tabs | **not tested** |

## How to use it

It is off unless `web/git.json` exists. Config formats, the role table, app registration and caveats are in
`README.md`, "Sign in with GitHub, GitLab or Gitea/Forgejo".

### Quickest try: your GitHub repository and a token

1. Create `web/git.json`:
   ```json
   { "backend": { "name": "github", "repo": "owner/repo" } }
   ```
2. Run `pnpm serve` and open http://127.0.0.1:8787/.
3. Wait for **Sign in** to become clickable, then paste a token. **Create a token** in the dialog opens GitHub's form.
   - Fine-grained token: repository permission Contents, read and write.
   - Invited collaborators on a personal repository need a classic token with `repo` instead.

For a one-click popup, add `base_url` (GitHub: the sveltia-cms-auth Worker) or `app_id` (GitLab, Gitea). The GitLab and
Gitea redirect URI is `<site URL, with its base path>/_shell/auth-callback.html`, for example
`https://<user>.github.io/<repo>/_shell/auth-callback.html`.

Committing `web/git.json` switches sign-in on for the deployed site. It holds no secrets.

### What happens

| Event | Behaviour |
| --- | --- |
| Sign in | The shell asks the git host who you are, creates or updates the Drupal account `login@host`, sets its role and logs it in through a one-time link |
| Reload | The role is checked again. A definite refusal signs you out |
| Git host unreachable on reload | The stored session and the Drupal login stay |
| `git.json` backend changed, or file removed | The stored session and the Drupal login are dropped on the next visit |
| `git.json` invalid or not loadable | An error is shown; the stored session and the Drupal login stay |
| Sign out (page header) | Clears the stored token and Drupal cookies |
| Reset site | Also clears the stored token |
| GitHub popup sign-in (`github` with `base_url`) | One CPU and no page preloading: COOP would cut the popup off |
| Any other setup | Several CPUs and preloading |

- Roles: repository admin → `administrator`, push → `content_editor`, anything else is refused. Each sign-in replaces
  both roles. A blocked account is refused.
- The git token stays in the browser shell and does not enter the guest (one exception under known issues). No Drupal
  module or image rebuild is needed.

## What changed

| File | Sign-in part |
| --- | --- |
| `web/git-auth.mjs` (new) | Config, git host requests, roles, OAuth popup, stored session |
| `web/auth-callback.html` (new) | GitLab/Gitea OAuth redirect target |
| `web/drupal-vm.mjs` | `loginAs()` |
| `web/index.html` | Buttons, dialog, styles |
| `web/app.mjs` | The sign-in section, session resume at boot, sign-out on Reset |
| `web/sw.js` | `shellPage()`, `mayIsolate()` |
| `README.md` | The sign-in section, the one-CPU sentence |

`mayIsolate()` in `sw.js` and the check in `app.mjs` `reloadIsolated()` state the same rule. Change both together.

## How to test

The test files are in this Claude session's scratchpad. **A reboot or cleanup can delete them.**

```sh
S=/tmp/claude-1000/-var-home-woldtwerk-Repositories-woldtwerk-drupal-wasm/60db17ec-ab8d-43f2-8fdb-206d2861b2fc/scratchpad/auth-verify
N=/var/home/woldtwerk/Repositories/woldtwerk/drupal-wasm/node_modules/.bin/node

$N --test $S/git-auth.test.mjs   # unit tests
sh $S/test-current.sh            # copies web/ and the image, runs the browser checks (ports 8792, 8793)
```

The browser checks need `/usr/bin/chromium-browser`. They use copies, not your `db/` or `web/drupal.ext4`.

They need about 1 GB free under your `/tmp` quota. When it is full, the guest fails with SQLite `disk I/O error` and
step 1 gets HTTP 500, which looks like a code bug.

To click through it with the mock, after `test-current.sh` has run once, use two terminals with `S` and `N` set:

```sh
$N $S/combined/e2e/mock-gitea.mjs
```

```sh
(cd $S/combined/e2e && PORT=8792 $N serve.mjs)
```

Open http://127.0.0.1:8792/. Tokens: `admin-token`, `editor-token`, `reader-token` (refused).

The mock also stands in for the GitHub Worker, and the checks answer `api.github.com` requests themselves.

The speed-work session has a service worker test outside this repository. `shellPage()` now reads `git.json`, so its
isolation case must answer 404 or a non-GitHub config, with a second case for GitHub with `base_url`.

## Known issues

Fixed during the work: Drupal's "set your new password" message after sign-in, a failed Drupal login still looking
signed in, the pasted token staying in the page, and Drupal staying logged in after the stored session was discarded.
The last fix came after the code audit, which found nothing critical or high. Open:

| Issue | Effect |
| --- | --- |
| Drupal's own "Log out" | The header still shows you signed in, and a reload logs you in again. It also replaces a local `admin` login |
| Git host or Worker on the site's own origin | The token is routed into the guest and sign-in fails |
| Hidden second page load after login | Probably makes signed-in reloads several seconds slower. It has no timeout, and a failed status is ignored |
| Dialog | Escape closes it during the Drupal login; closing the popup by hand leaves sign-in pending until Cancel |
| Cancel with a GitLab or Gitea popup | The popup stays open: the isolated page is cut off from it. After approval it closes itself |
| Smaller | A token might show in the console panel, one-time paths in PHP logs; cookies are cleared while other requests may be queued; a missing `git.json` answered with another status than 404 shows an error; a reload after sign-in or sign-out can land on "Access denied" |
| First visit after first deploying GitHub popup sign-in | A returning visitor's old service worker still isolates the page, so the popup can't finish. One reload fixes it. From reading the code, not tested |
| Future Drupal | `user_pass_rehash()` is deprecated |

By design: roles only shape the UI (repository permissions are the real protection), the local `admin` / `admin` login
still works, and scripts Drupal serves can read the tokens in `localStorage`.

## Decided: no password message

The hidden page load after login stays, although signed-in reloads are slower for it: 10.9–14.2 s in 6 runs, against
5.8–6.0 s in 2 earlier runs without it (older code and image, so not a clean comparison).

Not built or timed: on reload, log in again only if needed. Skip the login when `/user/login_status?_format=json`
reports a login and the git name and role are unchanged. It can't tell which account is logged in, and manual role
changes in Drupal would then last until the git name or role changes.

## Next steps towards pushing to git

- The guest has no network, so git host calls must come from the browser shell.
- The git (smart HTTP) endpoints of GitHub, GitLab and Codeberg sent no CORS headers when checked. Pushing from the
  browser therefore needs the hosts' REST APIs or a proxy.
- `content-config-plan.md` (not written as part of this work, not yet approved) covers export, import and the static
  site. Its author session says it would extend `web/git-auth.mjs` to fetch and commit content, after sign-in is
  committed. Check two points against it:
  - Earlier research here suggested Tome Sync drops numeric IDs, which would break Canvas references stored as
    `target_id`. The plan's test compared only status and page size. Not verified either way.
  - Earlier research here also said the exports include password hashes. The plan's test found none. Check the files
    before committing them.
