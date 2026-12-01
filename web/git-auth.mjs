// Sign-in with the site's git host (GitHub, GitLab, Gitea/Forgejo) and the Drupal role its repo permissions give.
// The guest has no network: every git host request happens here. No DOM access at import time: Node can test it.
// Adapted from Sveltia CMS (https://github.com/sveltia/sveltia-cms), MIT License, Copyright (c) 2026 Kohei Yoshino.

export const BACKENDS = { github: "GitHub", gitlab: "GitLab", gitea: "Gitea" };
const OAUTH = {
  gitlab: { authorize: "/oauth/authorize", token: "/oauth/token", scope: "api" },
  gitea: { authorize: "/login/oauth/authorize", token: "/login/oauth/access_token", scope: "read:repository,write:repository,read:user" },
};
const CHANNEL = "drupal-oauth."; // + state; also in auth-callback.html
const SESSION_KEY = "drupal-poc-auth";
const TIMEOUT = 30000; // the boot waits for these requests

/** refused: the host definitely denies access, so a stored session is worthless. Other failures may pass. */
class AuthError extends Error {
  constructor(message, refused = false) {
    super(message);
    this.refused = refused;
  }
}

// --- config

/** git.json next to this module, or null when there is none (sign-in off). */
export async function loadConfig(url = new URL("git.json", import.meta.url)) {
  let json;
  try {
    const r = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(TIMEOUT) });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    json = await r.json();
  } catch (err) {
    throw new Error(`git.json: ${err.message}`);
  }
  return parseConfig(json);
}

export function parseConfig(json) {
  const fail = (message) => {
    throw new Error(`git.json: ${message}`);
  };
  const backend = json?.backend;
  if (!backend) fail('missing "backend"');
  const { name, repo, base_url = "", app_id = "", branch = "" } = backend;
  if (!Object.hasOwn(BACKENDS, name)) fail(`backend.name must be one of ${Object.keys(BACKENDS).join(", ")}`);
  if (typeof base_url !== "string" || typeof app_id !== "string") fail("backend.base_url and backend.app_id must be strings");
  // Optional: the branch to commit to, "" for the repository's default branch. Not a session key: adding it
  // must not sign stored sessions out.
  if (typeof branch !== "string" || (branch && (/\s/.test(branch) || branch.includes("..") ||
    branch.startsWith("/") || branch.endsWith("/") || /[\^~:?*\[\\]/.test(branch)))) {
    fail("backend.branch is not a valid branch name");
  }
  const parts = typeof repo === "string" ? repo.split("/") : [];
  // GitLab projects may sit in nested groups.
  if (parts.length < 2 || (name !== "gitlab" && parts.length > 2) || !parts.every((p) => /^(?!\.\.?$)[\w.-]+$/.test(p))) {
    fail('backend.repo must be "owner/repo"');
  }
  let base = base_url || (name === "gitlab" ? "https://gitlab.com" : "");
  if (!base && name === "gitea") fail("backend.base_url is required for gitea");
  if (base) {
    let url;
    try {
      url = new URL(base);
    } catch {}
    if (!/^https?:$/.test(url?.protocol) || url.search || url.hash) fail("backend.base_url must be an http(s) URL");
    base = url.href.replace(/\/+$/, "");
  }
  return { name, repo, base_url: base, app_id, branch };
}

/** github needs the authenticator Worker, the others an OAuth application. */
export const canUseOAuth = (config) => !!(config.name === "github" ? config.base_url : config.app_id);

/** Where to create a personal access token. */
export function tokenPageURL({ name, base_url }) {
  if (name === "github") return "https://github.com/settings/personal-access-tokens/new?name=Drupal+on+unkernel&contents=write";
  if (name === "gitlab") return `${base_url}/-/user_settings/personal_access_tokens?name=Drupal+on+unkernel&scopes=api`;
  return `${base_url}/user/settings/applications`;
}

// --- requests

async function send(url, init) {
  let r, text;
  try {
    r = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(TIMEOUT), ...init });
    text = await r.text();
  } catch (err) {
    throw new AuthError(`${new URL(url).host} unreachable: ${err.message}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {}
  const rateLimited = r.status === 429 || (r.status === 403 &&
    (r.headers.get("x-ratelimit-remaining") === "0" || r.headers.has("retry-after") || /rate limit/i.test(text)));
  return { status: r.status, ok: r.ok, data, rateLimited };
}

/** The OAuth token endpoint. github: the authenticator Worker, which holds the client secret. */
async function requestTokens(config, params) {
  const github = config.name === "github";
  const r = await send(github ? `${config.base_url}/auth` : config.base_url + OAUTH[config.name].token, {
    method: "POST",
    headers: { Accept: "application/json", ...(github && { "Content-Type": "application/json" }) },
    // A form body needs no CORS preflight.
    body: github ? JSON.stringify(params) : new URLSearchParams({ client_id: config.app_id, ...params }),
  });
  const { access_token: token, refresh_token: refreshToken, error, error_description: description } = r.data ?? {};
  if (r.ok && token) return { token, refreshToken: refreshToken ?? params.refresh_token };
  // GitHub reports a rejected token with 200 and an error.
  const refused = !r.rateLimited && ([400, 401, 403].includes(r.status) || (r.ok && !!error));
  throw new AuthError(`token request failed: ${description ?? error ?? `HTTP ${r.status}`}`, refused);
}

const PERMISSIONS = "query($path: ID!){ project(fullPath: $path){ userPermissions { adminProject pushCode } } }";

/**
 * Who the token belongs to and the Drupal role its repo permissions give. An expired token is refreshed once;
 * onTokens gets the new pair right away, as a refresh token only works once.
 * Returns { host, id, login, role, token, refreshToken, defaultBranch }; no defaultBranch for gitlab.
 */
export async function identify(config, { token, refreshToken }, onTokens = () => {}) {
  const { name, base_url: base, repo } = config;
  let refreshed = false;
  async function api(url, { headers, ...init } = {}, isRepo = false) {
    const call = () => send(url, {
      ...init,
      headers: { Accept: "application/json", ...headers, Authorization: `${name === "gitea" ? "token" : "Bearer"} ${token}` },
    });
    let r = await call();
    if (r.status === 401 && refreshToken && !refreshed) {
      ({ token, refreshToken } = await requestTokens(config, { grant_type: "refresh_token", refresh_token: refreshToken }));
      refreshed = true;
      onTokens({ token, refreshToken });
      r = await call();
    }
    if (r.ok && r.data) return r.data;
    const refused = r.status === 401 || (r.status === 403 && !r.rateLimited) || (isRepo && r.status === 404);
    throw new AuthError(`${new URL(url).host}: HTTP ${r.status}${r.data?.message ? ` ${r.data.message}` : ""}`, refused);
  }

  let user, admin, push, defaultBranch;
  if (name === "gitlab") {
    user = await api(`${base}/api/v4/user`);
    const { data, errors } = await api(`${base}/api/graphql`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: PERMISSIONS, variables: { path: repo } }),
    });
    if (errors || !data) throw new AuthError(`permission check failed: ${errors?.[0]?.message ?? "no data"}`);
    // A project the user can't see is null.
    ({ adminProject: admin, pushCode: push } = data.project?.userPermissions ?? {});
  } else {
    const root = name === "github" ? "https://api.github.com" : `${base}/api/v1`;
    user = await api(`${root}/user`);
    const repository = await api(`${root}/repos/${repo}`, {}, true);
    admin = repository.permissions?.admin || repository.permissions?.maintain;
    push = repository.permissions?.push;
    defaultBranch = repository.default_branch;
  }

  const login = name === "gitlab" ? user.username : user.login;
  if (!user.id || !login) throw new AuthError("unexpected user response");
  const role = admin ? "administrator" : push ? "content_editor" : null;
  if (!role) throw new AuthError(`${login} has no write access to ${repo}`, true);
  const host = name === "github" ? "github.com" : new URL(base).hostname;
  return { host, id: user.id, login, role, token, refreshToken, defaultBranch };
}

// --- OAuth in a popup

/** A promise settled by run(), rejected when signal aborts. done aborts once it settles, to drop listeners. */
async function abortable(signal, run) {
  const done = new AbortController();
  try {
    return await new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      signal?.addEventListener("abort", () => reject(signal.reason), { signal: done.signal });
      run(resolve, reject, done.signal);
    });
  } finally {
    done.abort();
  }
}

/**
 * Run the OAuth flow in a popup and resolve to { token, refreshToken }. Call it straight from a click handler:
 * browsers block popups opened after an await.
 */
export async function signInWithOAuth(config, signal) {
  const github = config.name === "github";
  const url = github
    ? `${config.base_url}/auth?${new URLSearchParams({ provider: "github", site_id: location.hostname })}`
    : "about:blank";
  const popup = window.open(url, "drupal-oauth", "width=600,height=800");
  if (!popup) throw new AuthError("the browser blocked the sign-in popup");
  try {
    return await (github ? viaWorker : viaPkce)(config, popup, signal);
  } finally {
    popup.close();
  }
}

/** The authenticator Worker's handshake (the Netlify/Decap CMS protocol). */
function viaWorker(config, popup, signal) {
  const workerOrigin = new URL(config.base_url).origin;
  return abortable(signal, (resolve, reject, done) => {
    window.addEventListener("message", ({ source, origin, data }) => {
      if (source !== popup || origin !== workerOrigin || typeof data !== "string") return;
      if (data === "authorizing:github") return popup.postMessage(data, origin);
      const match = /^authorization:github:(?:success|error):(.+)$/s.exec(data);
      if (!match) return;
      let result;
      try {
        result = JSON.parse(match[1]);
      } catch {}
      if (result?.token) resolve({ token: result.token, refreshToken: result.refreshToken });
      else reject(new AuthError(result?.error ?? "malformed response from the authenticator"));
    }, { signal: done });
  });
}

const base64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Authorization Code Flow with PKCE; auth-callback.html reports back. */
async function viaPkce(config, popup, signal) {
  const { authorize, scope } = OAUTH[config.name];
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const state = base64url(crypto.getRandomValues(new Uint8Array(16)));
  const redirectUri = new URL("auth-callback.html", import.meta.url).href;
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  // Not window.opener or popup.closed: GitLab's Cross-Origin-Opener-Policy severs the popup from this window.
  const channel = new BroadcastChannel(CHANNEL + state);
  try {
    const reply = await abortable(signal, (resolve) => {
      channel.onmessage = (e) => resolve(e.data);
      popup.location.href = `${config.base_url}${authorize}?${new URLSearchParams({
        client_id: config.app_id,
        redirect_uri: redirectUri,
        response_type: "code",
        state,
        scope,
        code_challenge: challenge,
        code_challenge_method: "S256",
      })}`;
    });
    if (reply?.state !== state) throw new AuthError("sign-in failed: state mismatch");
    if (reply.error || !reply.code) throw new AuthError(reply.error_description || reply.error || "no authorization code");
    const tokens = await requestTokens(config, {
      grant_type: "authorization_code",
      code: reply.code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
    signal?.throwIfAborted();
    return tokens;
  } finally {
    channel.close();
  }
}

// --- session
// Like Sveltia CMS, the tokens live in localStorage. The Drupal iframe is same-origin: its scripts can read them.

const CONFIG_KEYS = ["name", "base_url", "repo", "app_id"];

/** Whether a session is stored, fitting the config or not. */
export function hasSession() {
  try {
    return localStorage.getItem(SESSION_KEY) !== null;
  } catch {
    return false;
  }
}

/** The stored { token, refreshToken, login, role }, or null. A session of another config is discarded. */
export function loadSession(config) {
  try {
    const session = JSON.parse(localStorage.getItem(SESSION_KEY));
    if (!session) return null;
    if (session.token && CONFIG_KEYS.every((k) => session[k] === config[k])) return session;
  } catch {}
  clearSession();
  return null;
}
export function saveSession(config, { token, refreshToken, login, role }) {
  try {
    const identity = Object.fromEntries(CONFIG_KEYS.map((k) => [k, config[k]]));
    localStorage.setItem(SESSION_KEY, JSON.stringify({ ...identity, token, refreshToken, login, role }));
  } catch {}
}
export function clearSession() {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {}
}
