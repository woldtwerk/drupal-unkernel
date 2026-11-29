// The shell's page cache and write queue in front of php -S, whose workers answer requests in parallel: reads may
// overlap each other, a write never overlaps a cacheable read, or Drupal could cache what it read before the edit.
// The site has one user and every change goes through here, so a write is the signal to drop the cache.
// Paths may start with a base path: none of these are anchored at the start.
const STATIC_ASSET = /\.(css|js|mjs|woff2?|ttf|otf|svg|png|jpe?g|gif|webp|avif|ico)$/i;
const CONTEXTUAL = /\/contextual\/render$/; // read-only in core
const COMPONENT_FORM = /\/canvas\/api\/v0\/form\/component-instance\//;
const LAYOUT = /\/canvas\/api\/v0\/layout(-content-template|-pattern)?\//;
const MUTATING = /\/(batch|cron|update\.php|user\/logout|user\/reset)(\/|$)/; // GETs that change state
const MAX_AGE = 30 * 60 * 1000; // Drupal forms keep server state that expires
const MAX_ENTRIES = 200;
const MAX_BODY = 2 * 1024 * 1024;

const header = (headers, name) => headers.find(([k]) => k.toLowerCase() === name)?.[1];

/** "pass": send at once; "read": cacheable; "write": alone (no other write, no read), drops the cache. */
function classify({ method, path, headers }) {
  const pathname = path.split("?")[0];
  if (method === "HEAD") return "pass";
  if (method === "GET") {
    if (STATIC_ASSET.test(pathname) || header(headers, "range") !== undefined) return "pass";
    return /[?&]token=/.test(path) || MUTATING.test(pathname) ? "write" : "read";
  }
  if (method === "POST" && CONTEXTUAL.test(pathname)) return "pass";
  // Canvas builds the selected component's settings form with a PATCH that saves nothing.
  return method === "PATCH" && COMPONENT_FORM.test(pathname) ? "read" : "write";
}

// Each Canvas layout PATCH holds the component instance's complete model, and the server ignores the stale
// auto-save hash from the same client: the newest one supersedes the earlier ones.
function coalesceKey({ method, path, body }) {
  if (method !== "PATCH" || !LAYOUT.test(path.split("?")[0])) return null;
  try {
    const { componentInstanceUuid, clientInstanceId, componentType } = JSON.parse(new TextDecoder().decode(body));
    if (!componentInstanceUuid || !clientInstanceId) return null;
    return JSON.stringify([path, clientInstanceId, componentInstanceUuid, componentType]);
  } catch {
    return null;
  }
}

function storable({ status, headers, body }) {
  if (status !== 200 || body.length > MAX_BODY || header(headers, "set-cookie") !== undefined) return false;
  if (!/html|json/i.test(header(headers, "content-type") ?? "")) return true;
  // A rendered status message must not show up again. Every page has the -fallback marker.
  return !/data-drupal-messages(?!-)/.test(new TextDecoder().decode(body));
}

/**
 * send(req) performs a request and resolves to { status, statusText, headers, body }; cookie() is the current
 * Cookie header. Returns request(req). Responses are shared with the cache: callers copy body, never mutate it.
 * request.writes() is -1 while a write is queued or running, else the number of writes issued so far.
 */
export function createProxy({ send, cookie }) {
  const cache = new Map(); // key → { res, at }, least recently used first
  const pending = new Map(); // key → result of an identical read in flight
  let generation = 0;
  let version = -1; // highest x-cache-version seen
  let queue = Promise.resolve(); // settles when every write issued so far is done
  let writing = 0; // writes queued or running
  let issued = 0; // writes ever issued
  const reads = new Set(); // forwarded reads in flight: the next write waits for them
  let tail = null; // newest write, while not sent yet
  let current = null; // write being sent

  function clear() {
    cache.clear();
    pending.clear();
    generation++;
  }

  // Added right before sending: a queued request carries the cookies valid by then.
  function withCookie(req) {
    const value = cookie();
    return value ? { ...req, headers: [...req.headers, ["Cookie", value]] } : req;
  }

  async function forward(req) {
    const res = await send(req);
    if (header(res.headers, "set-cookie") !== undefined) clear();
    // Lower numbers come from Drupal's own page cache.
    const seen = Number(header(res.headers, "x-cache-version") ?? NaN);
    if (seen > version) {
      if (version >= 0) clear();
      version = seen;
    }
    return res;
  }

  async function read(req) {
    await queue; // never overtake a write issued earlier
    const full = withCookie(req);
    const key = JSON.stringify([
      full.method,
      full.path,
      ...["cookie", "accept", "x-requested-with", "x-csrf-token"].map((name) => header(full.headers, name)),
      full.method === "PATCH" ? new TextDecoder().decode(full.body) : "",
    ]);
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      if (Date.now() - hit.at < MAX_AGE) {
        cache.set(key, hit);
        return { ...hit.res, cached: true };
      }
    }
    if (pending.has(key)) return pending.get(key);
    const sentIn = generation;
    // No await between `await queue` and here: a write issued after this read must find it in reads.
    const sent = forward(full);
    const settled = () => reads.delete(sent);
    reads.add(sent);
    sent.then(settled, settled);
    const result = sent
      .then((res) => {
        if (!writing && sentIn === generation && storable(res)) {
          cache.set(key, { res, at: Date.now() });
          if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
        }
        return res;
      })
      .finally(() => pending.get(key) === result && pending.delete(key));
    pending.set(key, result);
    return result;
  }

  function write(req) {
    const key = coalesceKey(req);
    issued++;
    clear();
    // Not sent yet: the newer request replaces it, and both callers get its response.
    if (key && tail?.key === key) {
      tail.req = req;
      return tail.result;
    }
    const job = { key, req, next: null };
    // Directly behind the same edit being sent: that caller gets this response instead,
    // or the editor would swap the preview back to stale text.
    if (key && !tail && current?.key === key) current.next = job;
    writing++;
    // reads is looked at only after the earlier writes: reads waiting for those are sent by then.
    job.sent = queue.then(() => Promise.allSettled(reads)).then(() => {
      if (tail === job) tail = null;
      current = job;
      return forward(withCookie(job.req));
    });
    job.result = job.sent.then((res) => (job.next ? job.next.result : res));
    queue = job.sent.catch(() => {}).then(() => {
      current = null;
      writing--;
      clear();
    });
    tail = job;
    return job.result;
  }

  async function request(req) {
    const kind = classify(req);
    if (kind === "pass") return forward(withCookie(req));
    return kind === "read" ? read(req) : write(req);
  }
  request.writes = () => (writing ? -1 : issued);
  return request;
}
