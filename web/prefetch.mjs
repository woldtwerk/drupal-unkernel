// Renders likely next pages in the background, so the proxy's cache already has them at the click.
// No DOM access at import time: Node can test it.
// Most clicked first, the slow Extend page last. Not /admin/config: its status message keeps it out of the cache.
const MENU = ["/admin/content", "/", "/admin/content/media", "/admin/appearance", "/admin/structure", "/admin/people",
  "/admin/modules"];
// Never loaded unasked: these may change state, are costly or aren't pages.
const UNSAFE = /logout|user\/reset|batch|cron|update\.php|canvas|contextual|system\/files|sites\//i;
const STATIC_ASSET = /\.(css|js|mjs|woff2?|ttf|otf|svg|png|jpe?g|gif|webp|avif|ico)$/i;
const DELAY = 200; // ms after a page load, before its menu links

/**
 * load(path) loads a page and returns a promise; writes() is the proxy's. At most concurrency loads run at once.
 * Returns { page(document), stop() }: call page on every page load, stop when the next navigation starts, so queued
 * pages don't compete with it.
 */
export function createPrefetcher({ base, concurrency, writes, load }) {
  let current; // the latest page: { queue, started, mark, timer }
  let running = 0;

  function pump() {
    while (running < concurrency && current?.queue.length) {
      // Nothing after a write until the next page: a GET between a save and its redirect would use up Drupal's
      // one-time status message.
      if (current.mark === -1 || writes() !== current.mark) {
        current.queue = [];
        return;
      }
      const path = current.queue.shift();
      current.started.add(path);
      running++;
      load(path).catch(() => {}).finally(() => {
        running--;
        pump();
      });
    }
  }

  /** The path to load for a link, or null when it must not be followed unasked. */
  function target(a, doc) {
    let url;
    try {
      url = new URL(a.getAttribute("href"), doc.baseURI);
    } catch {
      return null;
    }
    const here = new URL(doc.URL);
    if (a.hasAttribute("download") || url.origin !== here.origin || !url.pathname.startsWith(base + "/")) return null;
    const relative = url.pathname.slice(base.length);
    if (url.searchParams.has("token") || UNSAFE.test(relative) || STATIC_ASSET.test(relative)) return null;
    const path = url.pathname + url.search;
    return path === here.pathname + here.search ? null : path;
  }

  return {
    stop() {
      clearTimeout(current?.timer);
      current = undefined;
    },
    page(doc) {
      if (concurrency < 1) return;
      clearTimeout(current?.timer);
      const page = (current = { queue: [], started: new Set(), mark: writes() });
      const add = (path, first) => {
        if (page !== current || !path || page.started.has(path)) return;
        page.queue = page.queue.filter((p) => p !== path);
        page.queue[first ? "unshift" : "push"](path);
        pump();
      };
      doc.addEventListener("pointerover", (e) => {
        const a = e.target.closest?.("a[href]");
        if (a) add(target(a, doc), true);
      });
      page.timer = setTimeout(() => {
        const links = new Set([...doc.querySelectorAll("a[href]")].map((a) => target(a, doc)));
        for (const path of MENU) if (links.has(base + path)) add(base + path);
      }, DELAY);
    },
  };
}
