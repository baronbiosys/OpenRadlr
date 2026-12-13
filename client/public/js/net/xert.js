/**
 * "Connect to Xert" (docs/xert.md): logs the rider in to a Xert server with OAuth and PKCE, straight from the
 * browser (Xert registers this server as a public client, so there is no secret), and calls the few Xert
 * endpoints the integration uses, in version 2 of Xert's API (/oauth/v2/: XSS as {total, low, high, peak}, HIE in kJ,
 * errors as {error, message}). Tokens stay in this browser's storage. fetch, storage and crypto are injected
 * for tests.
 */

const TOKENS_KEY = "openradlr.xert.v1";
/** OpenRadlr is for cycling: Xert answers for the rider's cycling profile, whatever profile they use on Xert's site. */
export const SPORT = "Cycling"; // i18n-ok: an API value, not shown
/** What OpenRadlr asks Xert for (Xert's OAuth scopes): the rider's profile, targets, freshness, workouts and uploads. */
export const SCOPES = "profile training:read training:write workouts:read activities:write live:read live:location live:control"; // i18n-ok: API values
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
      scope: SCOPES,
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

  /** Signature ({ltp, ftp, hie (kJ), pp}), weight, status, today's targets and the workout of the day (GET oauth/v2/training_info). */
  trainingInfo() {
    return this.#api(`/oauth/v2/training_info?sport=${SPORT}`);
  }

  /** Today's Daily Summary: targets, completed and remaining XSS, freshness (GET oauth/v2/training/targets). */
  async today() {
    const summary = await this.#api(`/oauth/v2/training/targets?sport=${SPORT}`);
    return { ...summary, day: summary.days?.find((day) => day.today) ?? summary.days?.at(-1) ?? null };
  }

  /** Sets ("Very fresh", "Fresh", "Tired", "Very tired") or clears ("") today's freshness feedback. */
  setFreshness(value) {
    return this.#api("/oauth/v2/training/freshness", { method: "POST", body: new URLSearchParams({ value, sport: SPORT }) });
  }

  /** The connected account: username, name, weight (kg), avatar (GET oauth/v2/user). */
  user() {
    return this.#api("/oauth/v2/user");
  }

  /**
   * A workout resolved to watts and seconds for the rider's signature (GET oauth/v2/workout/{path}): name, description,
   * its sets (`workout`) and its XSS (`xss`: {total, low, high, peak}). training_info's `wotd.workout_id` is the day's.
   */
  workout(path) {
    return this.#api(`/oauth/v2/workout/${encodeURIComponent(path)}?sport=${SPORT}`);
  }

  /** Where to import Xert's engine from: a signed URL that works for a few minutes (GET oauth/v2/sdk). */
  async engineUrl() {
    return (await this.#api("/oauth/v2/sdk")).url;
  }

  /** Live Data settings for this rider: the channel, the websocket server and the source's member id (GET oauth/v2/live). */
  liveSettings() {
    return this.#api("/oauth/v2/live");
  }

  /** Signs a Live Data channel subscription for this websocket (POST oauth/v2/live/auth): {auth, channel_data}. */
  liveAuth(socketId, channelName) {
    return this.#api("/oauth/v2/live/auth", { method: "POST", body: new URLSearchParams({ socket_id: socketId, channel_name: channelName }) });
  }

  /** Uploads a FIT file; returns the activity's Xert page, or null. A file Xert can't take is an error from #api. */
  async upload(fitBytes, name) {
    const form = new FormData();
    form.append("file", new Blob([fitBytes], { type: "application/vnd.ant.fit" }), `${name}.fit`);
    form.append("name", name);
    const body = await this.#api("/oauth/v2/upload", { method: "POST", body: form });
    return body.activity?.url ?? null;
  }

  async #api(path, init = {}) {
    const response = await this.#authorized(`${this.url}${path}`, init);
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw Object.assign(new Error(body.message ?? body.error ?? `HTTP ${response.status}`), { status: response.status, code: body.error });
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

/**
 * A Xert workout's sets (GET oauth/workout/{path}) as OpenRadlr workout segments: each set's work interval, repeated
 * interval_count times with its rest, from power_start to power_end (a ramp) or at power, as fractions of `ftp`.
 * OpenRadlr's workouts go up to 3 × FTP, so harder efforts are capped there.
 */
export function workoutSegments(sets, ftp) {
  const fraction = (watts) => Math.min(3, Math.max(0, (Number(watts) || 0) / ftp));
  const segments = [];
  for (const set of sets ?? []) {
    const label = String(set.name ?? "");
    const from = fraction(set.power_start ?? set.power);
    const to = fraction(set.power_end ?? set.power);
    const kind = /warm/i.test(label) ? "warmup" : /cool/i.test(label) ? "cooldown" : Math.max(from, to) > 1 ? "on" : from !== to ? "ramp" : "steady";
    for (let i = 0; i < Math.max(1, set.interval_count ?? 1); i += 1) {
      if (set.duration > 0) segments.push({ durationS: set.duration, from, to, label, kind });
      if (set.duration_rest > 0) segments.push({ durationS: set.duration_rest, from: fraction(set.power_rest), to: fraction(set.power_rest), label, kind: "off" });
    }
  }
  return segments;
}
