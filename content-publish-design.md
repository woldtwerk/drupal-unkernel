# Design: content sync and saving to git (step 4)

State: **agreed 2026-11-30**. Implemented: order step 0 (sign-in tried on the live site), step 1 (the 4a guest), step
2 (the 4a shell: **Save to git**) and 4b (content sync at boot), not yet deployed; also the routing step 4 (Tome's
static export at the root, `/user/login` boots the shell). Builds on `content-config-plan.md`; differences are listed
at the end.

Goal: an editor signs in on the live site, changes content, and the change lands in the repository. Visitors get it.

Two parts, each useful and testable alone:

| Part | What | Visitors get a change after | Saved browser changes dropped |
| --- | --- | --- | --- |
| **4a: Save to git** | Browser → git | A full build, about 4 min (as today) | On every content save |
| **4b: Sync** | git → browser, without a new image | A deploy without a build, about 1–2 min | Only by code or config changes |

## Measured (2026-11-30, guest under Node, 1 CPU)

On a copy of a local step-2 image (the earlier PHP build), with today's content of 56 files.

| Test | Result |
| --- | --- |
| Export all content in the guest | **Byte-identical** to `drupal/content` (56 of 56) |
| Time for that | 22–58 s, mostly the 7 Canvas pages |
| Change one node's title | That node changes, **and a redirect appears** |
| That redirect's export | Points to the node by UUID, so it can move between installs (import not run) |
| Alternative to tracking changes: hash every entity | 4–10 s, stable across reboots. Grows with the content |

Consequences: the guest's export can be committed as it is; exporting everything on each save is too slow.

**Gap in step 2:** `export-content.php` starts from pages, nodes, menu links, files and crops, and follows what they
reference. Redirects, and media or terms that nothing uses, are lost, also by `pnpm export-site`. 4a fixes it.

**Core limitation:** an export names each binary after the file's name, all in `content/file/`, and overwrites
(from reading core's code, not run). Two uploads called `hero.jpg` in different months would share one binary, and
one of them would show the wrong image after the next build. Today's 10 files have distinct names.

## 4a: Save to git

```
shell                                guest (Drupal)                      git host
 "Save to git" ──────────────────▶  export the changed entities
               ◀──────────────────  files + the git SHA each was based on
 dialog: list, commit message
 ───────────────────────────────────────────────────────────────────▶    head and its content/ tree
 conflict check ─ one commit ──────────────────────────────────────▶    branch moves
 ────────────────────────────────▶  note the new SHAs, clear the list     workflow builds and deploys
```

### Guest: module `git_content`

- **Tracks** inserts, updates and deletes in the key-value store: type, UUID, label, a token new on every save, and for
  files every name the binary had. Saving content in Drupal stays as fast as now. The import empties the list.
- **Exports** the listed entities and what they reference, when asked. One class, used by the shell (`contentChanges()`
  and `contentSaved()` in `web/drupal-vm.mjs`, run like `loginAs()`) and by `export-content.php` (everything).
  References to other types are skipped with a warning.
- **Types, an allowlist:** `canvas_page`, `node`, `media`, `file`, `crop`, `menu_link_content`, `taxonomy_term`,
  `redirect`, and the accounts these refer to. Generated media icons stay out.
- **Authors** (decided 2026-11-30: user names may be in git): an account is exported with its name and status only,
  no password, e-mail address, roles or login times. User 1 stays referenced by ID, as today. Sign-in finds an
  imported account again by its UUID, derived from the git account, and sets its role.
- **Unique file names:** an upload whose name another file has gets a suffix (core's upload sanitize event). The
  export refuses files that still share one, and a deletion never removes a binary another file uses.
- **Baseline:** after its import, `import-content.php` stores the git blob SHA of every file in `drupal/content` in the
  database. A file whose export has that SHA hasn't changed and is left out. After a save the guest records the new
  SHAs. All of this lives on the guest disk, so a new image resets it together with the content.
  The build fails if warming the image changes the list: every visitor would see that as unsaved. A locally built image
  can carry changes made in `db/`.
- **Time** in the guest (Node, 1 CPU): 1–2 s for a few small changes, 3–4 s for a Canvas page, about 6 s for a page
  that uses the 9.9 MB video.
- **Known limits:** a file created without the upload event (Canvas has such a path), or renamed by Drupal because an
  unused file of that name is on disk, can share a name; the export then refuses until one is renamed or removed.
  Changed binaries are held in memory, base64 encoded: one 70 MB file exported in 7 s. unkernel stops a program at
  256 MiB of output (about 190 MB of binaries in one save), and PHP's 512 MB limit may stop it earlier.

### Shell: `web/git-content.mjs` and a button

- **Save to git**, shown when signed in with git. Not "Publish": Canvas has its own Publish, which saves a page in
  Drupal and comes first.
- Dialog: new, changed and deleted items by title, drafts marked, a commit message.
- Commits to `backend.branch` from `git.json`, default: the repository's default branch.
- GitHub: Git Data API (blobs, tree on top of head, commit, move the ref without force). If the branch moved, check
  again once. A protected branch refuses the commit: the dialog shows the host's message.

### Conflicts

| For each file, compared with the branch head | Result |
| --- | --- |
| Head has the SHA the change was based on | Saved |
| Head already has the new content | Nothing to do |
| Head has something else | Listed as a conflict, nothing is committed |

A conflict ends the save: the new image brings git's version, and the editor redoes the change. Saving only part of a
set could commit a page without the media it uses.

### Safety

- The shell commits only `drupal/content/<allowed type>/<file name>`, whatever the guest returns. Workflows and code
  can't be written from the browser.
- A public repository makes **drafts, unpublished content and authors' user names public**. The dialog says so when
  it saves a draft.
- Uploads are committed as they are. GitHub refuses files over 100 MB.
- A commit that doesn't import fails the workflow, and the live site stays as it was.
- Unchanged: scripts Drupal serves can read the token (same origin). The repository permissions are the protection.

### Not saved

- **Configuration** changed in the browser: content types, views, site name, and Canvas global regions, code
  components and brand kit. Change it locally and run `pnpm export-site`.
- **Canvas auto-saves** not yet published in Canvas.
- **A renamed account** on its own: its file is updated with the next saved content that refers to it.
- **Pending drafts** of content that is already published: only the live revision is exported.
- Edits not saved to git are lost when a new image arrives: a code or config commit, or the workflow's `rebuild`
  input. A content commit no longer drops them (4b).

### Sign-in setup

The workflow writes `_shell/git.json` for its own repository when `web/git.json` isn't committed. A new repository then
has sign-in with a pasted token and no setup. The popup still needs the Worker.

## 4b: Sync without a new image

The workflow deploys the shell, unkernel and the image; `drupal/content` is no longer an image input. A content commit
reuses the image and publishes the content files beside the shell:

1. **Workflow:** `git ls-files` hashes everything except `drupal/content`, so a content commit keeps the deployed image.
   The `workflow_dispatch` input `rebuild` builds one anyway (and still records `inputs`).
2. **Assemble:** copies `drupal/content` to `_site/_shell/content/` and writes `_site/_shell/content.json`, path →
   git blob SHA (`git hash-object --no-filters`, so it works without an index): `{"node/<uuid>.yml": "<sha>", …}`.
   The static export is copied first, so it can't replace them.
3. **Shell, after booting:** fetches `content.json` (no cache, like `image.json`) and compares it with the guest's
   `git_content.published` map. Nothing differs: no further guest call. Otherwise it downloads only the differing
   files as `_shell/content/<path>?<sha>`, checks each git blob SHA, refuses paths outside the content allowlist, and
   hands them to the guest (`web/content-sync.mjs`, `contentSync()` in `web/drupal-vm.mjs`).
4. **Guest:** imports them and records the new SHAs (`git_content.sync`). A second key-value collection, `pending`,
   lists this browser's saves the site hasn't published yet. `setBaseline()` (image build) sets published = base and
   clears pending; `saved()` appends to pending. A sync never calls `setBaseline()`.

For each path where the published SHA differs from the stored one: if it equals the browser's base, the browser's own
save arrived (or both deleted) — import nothing, clear pending; if it is in pending, an older own save arrived after a
newer one — import nothing; otherwise git wins: create, update or delete, set base, clear pending. Paths whose SHA is
unchanged are untouched, so browser-only changes stay and stay listed as unsaved. A failed path keeps its old
published SHA and is retried at the next boot.

- The import runs as the administrator in one explicit outer transaction (released before the script ends), with a
  nested transaction per entity; a failure rolls that entity back, is reported as a warning and does not block the
  others. Deletions run first (crops, then the rest, files last; users are only forgotten, never deleted), then
  creates and updates: users, files, crops, then the rest in core Finder's dependency order. Creates use core's
  `Importer::importContent()` with one entity per temp directory; updates build the entity with its private
  `toEntity()` (reflection), copy the YAML's fields onto the loaded entity, clear fields git no longer has, keep the
  path alias's pid (and delete a removed alias), and save a new revision with the log message "Updated from git".
- Binaries of new file entities come from core's importer; a changed binary overwrites the existing file and flushes
  its image derivatives. A changed crop flushes them too. A new git file whose name a local upload has keeps the name:
  the local file (and its crop) is moved to a free name and stays listed as unsaved. A missing binary for a new file
  entity is a warning. The revision log is not exported, so an imported entity exports to git's bytes.
- The import fires the tracking hooks; the sync keeps the pre-sync change list minus the entities git won (plus the
  moved local file). Right after a pure git sync `changes()` is empty.
- Change tracking, path aliases and crops are verified against the full content B: exportAll() is byte-identical and
  there are no duplicate aliases, crops or file names. Core's private `toEntity()` is covered by every update in that
  test.

| Since the baseline | Result |
| --- | --- |
| Changed in git only | Imported as a new revision |
| Changed in the browser only | Kept, still waiting to be saved |
| Changed in both | Git wins, on top; the browser's edit stays as the previous revision where revisions exist |
| New / deleted in git | Created / deleted |

- Each boot imports everything changed since the image was built. A manual `rebuild` on the workflow resets that.
- If a file or crop changed, the shell drops the affected entries of its asset cache (originals too); Drupal
  regenerates derivatives on the next request.
- The save dialog's conflict text asks for a reload once the site has been rebuilt, then the change again.

### Measured (2026-12-01, freshly built image, guest under Node, 1 CPU)

Whole content B: 14 changed paths — 6 new entities, 4 updates, 2 deletions, including a Canvas page, a node, media
with an upload, a menu link, a binary, a crop, two user names and a new user referenced by content.

| Test | Result |
| --- | --- |
| `contentPublished` alone (no Drupal boot) | 0.3–0.35 s |
| A boot with nothing changed (`content-sync.mjs`) | 0.3 s |
| One changed Canvas page, PHP sync | 24 s, peak 36 MiB, RSS 113 MiB |
| Whole content B, PHP sync | 74 s, peak 48 MiB, RSS 135 MiB |
| Whole content B, `content-sync.mjs` end to end | 96 s |

### Known limits

- Sync runs only at boot. An already open tab keeps the content it booted with until reloaded.
- **Unverified:** an unpublished Canvas auto-save of a page git changed may overwrite git when it is published later.
- New uploads' derivatives are generated in the guest until the next image build (the image's pre-generated ones are
  only for the content it was built from).
- The `rebuild` input is the way to get a new image without a code or config change.

## Verification

| Part | Check |
| --- | --- |
| 4a | Unit tests of `git-content.mjs` against a mock host: conflict, moved branch, refused path, deletion |
| 4a | In a built image: edit a node, upload media, delete a page → exactly those files; install from the result; export again → no difference |
| 4a | Redirect, media and term round trip through `site:install` |
| 4a | Two uploads with the same name: both images are right after a reinstall |
| 4a | Headless browser with a mocked GitHub API: sign in, edit, save |
| 4a | **You**, once on the live site: sign in with a real token (done 2026-11-30) and save |
| 4b | Image from commit A, content from commit B: every row of the table above; core's private method; exportAll() = B and no duplicate aliases or crops |

## Order

0. **Try the existing sign-in on the live site** with your own token, before building on it. The generated `git.json`
   (see Sign-in setup) comes first and shows **Sign in** to every visitor.
1. 4a guest: module, export, baseline, the export gap. Done, not yet deployed.
2. 4a shell: GitHub commit and dialog. Done, not yet deployed.
3. 4b, after 4a has been used on the live site.

## Differences from `content-config-plan.md`

| Plan | Here | Why |
| --- | --- | --- |
| Export on every save | Track on save, export when saving to git | A Canvas page takes seconds to export |
| Users exported without password and e-mail | Name and status only; user 1 not exported | Sign-in sets roles; no clash with the installed admin |
| Sync through the git host's API after sign-in | Content published beside the image | Works for every visitor, no rate limits |
| Unsaved edits kept outside the disk | Published content beside the image, imported at boot | A code or config deploy still replaces the image; a content commit doesn't |
| Revision history from git log, local folder, static export | Later | Not needed to save and sync |
| GitHub, GitLab, Gitea | GitHub first | The deploy workflow is GitHub's |

## Decisions (2026-11-30)

1. Two parts, 4a first and live before 4b.
2. User names may be in git.
3. 4b gets content from the deployed site, not from the git host's API.
4. GitHub first, GitLab and Gitea later.
5. Sign-in is on by default through the generated `git.json`.
6. The button is **Save to git**, as Canvas has its own Publish.
7. Sign-in goes live now, for order step 0.
