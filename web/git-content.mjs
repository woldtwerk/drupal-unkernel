// Everything the shell sends to GitHub about content: one commit for a save. No DOM access at import time, so
// Node can test it. The guest has no network: every request happens here.

const API = "https://api.github.com";
const TIMEOUT = 30000; // a normal request
const UPLOAD_TIMEOUT = 600000; // a blob can be large (10 min)
const PREFIX = "drupal/content/";
// The guest may export these, and nothing else: no workflow or code can be written from the browser.
const TYPES = new Set(["canvas_page", "node", "media", "file", "crop", "menu_link_content", "taxonomy_term", "redirect", "user"]);
const UUID_YML = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.yml$/i;
const CONTROL = /[\u0000-\u001f\u007f]/;

/** A git host request that failed: status 0 for an unreachable host. */
class RequestError extends Error {
  constructor(message, status, data) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

/** Refuse a path outside drupal/content/<allowed type>/<allowed name>, before any request. */
export function checkPath(path) {
  const parts = typeof path === "string" ? path.split("/") : [];
  const [type, name] = parts;
  const allowed = parts.length === 2 && TYPES.has(type) && (type === "file"
    ? name.length > 0 && name[0] !== "." && !CONTROL.test(name)
    : UUID_YML.test(name));
  if (!allowed) throw new Error(`Not a content path: ${path}`);
}

/** The git blob SHA of bytes: SHA-1 of "blob <length>\0" followed by the bytes. */
export async function blobSha(bytes) {
  const header = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const blob = new Uint8Array(header.length + bytes.length);
  blob.set(header);
  blob.set(bytes, header.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", blob));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const bytesOf = (base64) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

/** A branch as path segments, each encoded: "feature/x" keeps its slash. */
const segments = (branch) => branch.split("/").map(encodeURIComponent).join("/");

async function request(url, { method = "GET", body, timeout = TIMEOUT, token } = {}) {
  let r, text;
  try {
    r = await fetch(url, {
      method,
      cache: "no-store",
      signal: AbortSignal.timeout(timeout),
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    text = await r.text();
  } catch (err) {
    throw new RequestError(`api.github.com unreachable: ${err.message}`, 0);
  }
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {}
  if (!r.ok) {
    const details = [data?.message, ...(Array.isArray(data?.errors) ? data.errors.map((e) => e?.message) : [])].filter(Boolean);
    throw new RequestError(`api.github.com: HTTP ${r.status}${details.length ? ` ${details.join("; ")}` : ""}`, r.status, data);
  }
  return data;
}

/**
 * Save content changes as one commit on config.branch (else defaultBranch).
 * config is git.json's parseConfig(); token a personal access token or OAuth token.
 * files are contentChanges()'s files: { path, base, content (base64 or null), ... }.
 * Returns { commit, saved } or { conflicts }; saved maps every given path to its new blob SHA (null: deleted).
 */
export async function saveContent(config, { token, defaultBranch }, files, message) {
  for (const file of files) checkPath(file.path);
  const branch = config.branch || defaultBranch;
  if (!branch) throw new Error("No branch to save to.");
  const root = `${API}/repos/${config.repo}`;
  const api = (path, options = {}) => request(root + path, { token, ...options });
  const ref = segments(branch);
  // Each file's next blob SHA, computed once: a retry doesn't re-encode anything.
  const staged = [];
  for (const file of files) {
    staged.push({ file, next: file.content === null ? null : await blobSha(bytesOf(file.content)) });
  }
  const uploaded = new Set(); // blob SHAs sent, so a retry after a moved branch doesn't upload them again
  let moved = false;

  for (;;) {
    const at = (await api(`/git/ref/heads/${ref}`))?.object?.sha;
    if (!at) throw new RequestError("api.github.com: unexpected ref response", 0);
    const commit = await api(`/git/commits/${at}`);
    const rootTree = commit?.tree?.sha;
    if (!rootTree) throw new RequestError("api.github.com: unexpected commit response", 0);

    // The content tree, walking non-recursively: root, "drupal", "content".
    let tree = rootTree;
    let missing = false;
    for (const name of ["drupal", "content"]) {
      const data = await api(`/git/trees/${tree}`);
      if (data?.truncated) throw new RequestError("api.github.com: tree response truncated", 0);
      const entry = data?.tree?.find((e) => e.path === name && e.type === "tree");
      if (!entry) {
        missing = true;
        break;
      }
      tree = entry.sha;
    }
    const paths = Object.create(null);
    if (!missing) {
      const data = await api(`/git/trees/${tree}?recursive=1`);
      if (data?.truncated) throw new RequestError("api.github.com: tree response truncated", 0);
      for (const entry of data?.tree ?? []) if (entry.type === "blob") paths[entry.path] = entry.sha;
    }

    const include = [];
    const conflicts = [];
    for (const { file, next } of staged) {
      const head = paths[file.path] ?? null;
      // Nothing to do first: this heals a save that was committed but not recorded.
      if (head === next) continue;
      if (head === (file.base ?? null)) include.push({ file, next });
      else conflicts.push(file);
    }
    if (conflicts.length) return { conflicts };
    const saved = Object.fromEntries(staged.map(({ file, next }) => [file.path, next]));
    if (!include.length) return { commit: null, saved };

    for (const { file, next } of include) {
      // The guest's base64 goes up unchanged; the host's SHA must be the one computed here.
      if (next === null || uploaded.has(next)) continue;
      const blob = await api("/git/blobs", {
        method: "POST",
        body: { content: file.content, encoding: "base64" },
        timeout: UPLOAD_TIMEOUT,
      });
      if (blob?.sha !== next) throw new RequestError(`api.github.com: blob SHA mismatch for ${file.path}`, 0);
      uploaded.add(next);
    }

    const treeBody = include.map(({ file, next }) => ({ path: PREFIX + file.path, mode: "100644", type: "blob", sha: next }));
    const newTree = (await api("/git/trees", { method: "POST", body: { base_tree: rootTree, tree: treeBody } }))?.sha;
    if (!newTree) throw new RequestError("api.github.com: unexpected tree response", 0);
    const created = (await api("/git/commits", {
      method: "POST",
      body: { message, tree: newTree, parents: [at] },
    }))?.sha;
    if (!created) throw new RequestError("api.github.com: unexpected commit response", 0);

    try {
      await api(`/git/refs/heads/${ref}`, { method: "PATCH", body: { sha: created, force: false } });
      return { commit: created, saved };
    } catch (err) {
      if (err.status !== 422) throw err;
      // Refused. A branch that moved is retried once; a protected branch keeps its message.
      const now = (await api(`/git/ref/heads/${ref}`))?.object?.sha;
      if (now === at) throw err;
      if (moved) throw new RequestError("The branch keeps changing; try again.", 422, err.data);
      moved = true;
    }
  }
}
