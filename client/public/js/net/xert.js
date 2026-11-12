/**
 * "Connect to Xert" (docs/xert.md): logs the rider in to a Xert server with OAuth and PKCE, straight from the
 * browser (Xert registers this server as a public client, so there is no secret), and calls the few Xert
 * endpoints the integration uses. Tokens stay in this browser's storage. fetch, storage and crypto are injected
 * for tests.
 */

const TOKENS_KEY = "openradlr.xert.v1";
const LOGIN_KEY = "openradlr.xert.login";
/** The query parameter Xert sends the rider back with, so the menu knows the code is Xert's. */
export const CALLBACK_PARAM = "xert";

/** Base64url without padding, as PKCE uses it. */
export function base64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A PKCE verifier and its S256 challenge (RFC 7636). */
export async function pkcePair(crypto = globalThis.crypto) {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(48)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64url(new Uint8Array(digest)) };
}

export class XertClient {
  /**
   * @param {{url: string, clientId: string, redirectUri: string, fetch?: typeof fetch, storage?: Storage, session?: Storage,
   *   crypto?: Crypto, now?: () => number}} options
   */
  constructor({ url, clientId, redirectUri, fetch: fetchFn = (...args) => globalThis.fetch(...args), storage = globalThis.localStorage, session = globalThis.sessionStorage, crypto = globalThis.crypto, now = () => Date.now() }) {
    Object.assign(this, { url, clientId, redirectUri, fetch: fetchFn, storage, session, crypto, now });
  }

  get connected() {
    return Boolean(this.#tokens()?.access);
  }

  /** The Xert address to send the rider to; remembers the verifier and state for completeLogin. */
  async loginUrl() {
    const { verifier, challenge } = await pkcePair(this.crypto);
    const state = base64url(this.crypto.getRandomValues(new Uint8Array(16)));
    this.session.setItem(LOGIN_KEY, JSON.stringify({ verifier, state }));
    const query = new URLSearchParams({
      client_id: this.clientId,
      response_type: "code",
      redirect_uri: this.redirectUri,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    return `${this.url}/oauth/authorize?${query}`;
  }

  /**
   * Back from Xert: trades the code in `url` for tokens. Returns false when `url` isn't Xert's callback;
   * throws when the login failed or the state doesn't match the one this browser started.
   */
  async completeLogin(url) {
    const params = new URL(url).searchParams;
    if (!params.has(CALLBACK_PARAM)) return false;
    const started = JSON.parse(this.session.getItem(LOGIN_KEY) ?? "null");
    this.session.removeItem(LOGIN_KEY);
    if (params.get("error")) throw new Error(params.get("error_description") ?? params.get("error"));
    if (!started || params.get("state") !== started.state || !params.get("code")) throw new Error("login_state");
    await this.#token({ grant_type: "authorization_code", code: params.get("code"), redirect_uri: this.redirectUri, code_verifier: started.verifier });
    return true;
  }

  logout() {
    this.storage.removeItem(TOKENS_KEY);
  }

  /** Signature ({ltp, ftp, hie (kJ), pp}), weight, status and today's targets (GET oauth/training_info). */
  trainingInfo() {
    return this.#api("/oauth/training_info");
  }

  /** Today's Daily Summary: targets, completed and remaining XSS, freshness (GET oauth/training/targets). */
  async today() {
    const summary = await this.#api("/oauth/training/targets");
    return { ...summary, day: summary.days?.find((day) => day.today) ?? summary.days?.at(-1) ?? null };
  }

  /** Sets ("Very fresh", "Fresh", "Tired", "Very tired") or clears ("") today's freshness feedback. */
  setFreshness(value) {
    return this.#api("/oauth/training/freshness", { method: "POST", body: new URLSearchParams({ value }) });
  }

  /** The workout of the day as .zwo text with its name, or null when there is none. */
  async workoutOfTheDay() {
    const info = await this.#api("/oauth/training_info?format=zwo");
    const download = info.wotd?.url;
    if (!download) return null;
    const response = await this.#authorized(download.replace(/^https?:\/\/[^/]+/, this.url));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return { name: info.wotd.name, zwo: await response.text() };
  }

  /** Uploads a FIT file; returns the activity's Xert page, or null. */
  async upload(fitBytes, name) {
    const form = new FormData();
    form.append("file", new Blob([fitBytes], { type: "application/vnd.ant.fit" }), `${name}.fit`);
    form.append("name", name);
    const body = await this.#api("/oauth/upload", { method: "POST", body: form });
    const file = body.json?.files?.[0];
    if (!file || file.error || file.status === "Error") throw new Error(file?.error ?? "upload_failed");
    return file.url ?? null;
  }

  async #api(path, init = {}) {
    const response = await this.#authorized(`${this.url}${path}`, init);
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.success === false) {
      throw Object.assign(new Error(body.message ?? body.error_description ?? `HTTP ${response.status}`), { status: response.status });
    }
    return body;
  }

  /** A request with the access token, refreshed once when it has expired. */
  async #authorized(url, init = {}) {
    const send = () => this.fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${this.#tokens()?.access}` } }); // i18n-ok
    if (!this.connected) throw Object.assign(new Error("not_connected"), { status: 401 });
    if (this.#tokens().expires <= this.now()) await this.#refresh();
    let response = await send();
    if (response.status === 401) {
      await this.#refresh();
      response = await send();
    }
    return response;
  }

  async #refresh() {
    const refresh = this.#tokens()?.refresh;
    try {
      if (!refresh) throw new Error("no_refresh_token");
      await this.#token({ grant_type: "refresh_token", refresh_token: refresh });
    } catch (error) {
      // An expired or revoked login: connect again.
      this.logout();
      throw Object.assign(error, { status: 401 });
    }
  }

  async #token(fields) {
    const response = await this.fetch(`${this.url}/oauth/token`, { method: "POST", body: new URLSearchParams({ client_id: this.clientId, ...fields }) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.access_token) throw new Error(body.error_description ?? body.error ?? `HTTP ${response.status}`);
    this.storage.setItem(TOKENS_KEY, JSON.stringify({
      access: body.access_token,
      refresh: body.refresh_token ?? this.#tokens()?.refresh ?? null,
      // A minute early, so a request never goes out with a token about to expire.
      expires: this.now() + (body.expires_in - 60) * 1000,
    }));
  }

  #tokens() {
    try {
      return JSON.parse(this.storage.getItem(TOKENS_KEY) ?? "null");
    } catch {
      return null;
    }
  }
}
