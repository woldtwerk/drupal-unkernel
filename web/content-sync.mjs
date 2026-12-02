// Fetches the content a deploy published beside the shell and hands what changed to the guest. No DOM access at
// import time, so Node can test it. A local server has no content.json: then there is nothing to sync.
import { contentPublished, contentSync } from "./drupal-vm.mjs";
import { blobSha, checkPath } from "./git-content.mjs";

const toBase64 = (bytes) => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

/**
 * Imports everything git changed since this browser took the content over.
 *
 * Returns { status: "none" | "current" | "synced", paths, ...counts }.
 * base overrides import.meta.url for a test server.
 */
export async function syncContent(vm, { base = import.meta.url } = {}) {
  const at = new URL("content.json", base);
  const res = await fetch(`${at}?${Date.now()}`, { cache: "no-store" });
  if (res.status === 404) return { status: "none", paths: [] };
  if (!res.ok) throw new Error(`content.json: HTTP ${res.status}`);
  const published = await res.json();
  if (!published || typeof published !== "object" || Array.isArray(published)) {
    throw new Error("content.json: not a map");
  }

  const stored = await contentPublished(vm);
  const added = Object.keys(published).filter((path) => published[path] !== stored[path]);
  const removed = Object.keys(stored).filter((path) => !(path in published));
  const paths = [...added, ...removed];
  // Nothing differs: don't ask the guest again.
  if (!paths.length) return { status: "current", paths };

  for (const path of paths) checkPath(path);
  const files = {};
  for (const path of added) {
    const segments = path.split("/").map(encodeURIComponent).join("/");
    const file = await fetch(`${new URL(`content/${segments}`, base)}?${published[path]}`, { cache: "no-store" });
    if (!file.ok) throw new Error(`content/${path}: HTTP ${file.status}`);
    const bytes = new Uint8Array(await file.arrayBuffer());
    // A CDN may answer with an older file despite the query (the design's content/<path>?<sha>).
    if (await blobSha(bytes) !== published[path]) throw new Error(`content/${path}: checksum mismatch`);
    files[path] = toBase64(bytes);
  }

  return { status: "synced", paths, ...(await contentSync(vm, { published, files })) };
}
