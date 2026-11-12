import { test } from "node:test";
import assert from "node:assert/strict";
import { XertClient, base64url, pkcePair } from "../public/js/net/xert.js";

const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => body });

class MemoryStorage {
  #items = new Map();
  getItem(key) {
    return this.#items.has(key) ? this.#items.get(key) : null;
  }
  setItem(key, value) {
    this.#items.set(key, String(value));
  }
  removeItem(key) {
    this.#items.delete(key);
  }
}

const REDIRECT = "https://ride.example/?xert=callback";

function client(responses, { now = () => 1_000_000, storage = new MemoryStorage(), session = new MemoryStorage() } = {}) {
  const calls = [];
  const fetch = async (url, options = {}) => {
    calls.push({ url, ...options });
    return responses.shift();
  };
  const xert = new XertClient({ url: "https://xert.example", clientId: "openradlr", redirectUri: REDIRECT, fetch, storage, session, now });
  return { xert, calls, storage, session };
}

/** A client that went through the login with the given token response. */
async function connected(responses, token = { access_token: "a1", refresh_token: "r1", expires_in: 3600 }, options) {
  const setup = client([reply(200, token), ...responses], options);
  const login = new URL(await setup.xert.loginUrl());
  await setup.xert.completeLogin(`${REDIRECT}&code=c1&state=${login.searchParams.get("state")}`);
  setup.calls.length = 0;
  return setup;
}

test("PKCE: the challenge is the verifier's SHA-256, base64url", async () => {
  const { verifier, challenge } = await pkcePair();
  assert.match(verifier, /^[A-Za-z0-9_-]{64}$/);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  assert.equal(challenge, base64url(digest));
  assert.equal(base64url(new Uint8Array([251, 255])), "-_8");
});

test("login sends the rider to Xert with an S256 challenge and comes back with tokens", async () => {
  const { xert, calls } = client([reply(200, { access_token: "a1", refresh_token: "r1", expires_in: 3600 })]);
  assert.equal(xert.connected, false);
  const url = new URL(await xert.loginUrl());
  assert.equal(url.origin + url.pathname, "https://xert.example/oauth/authorize");
  assert.equal(url.searchParams.get("client_id"), "openradlr");
  assert.equal(url.searchParams.get("redirect_uri"), REDIRECT);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");

  assert.equal(await xert.completeLogin(`${REDIRECT}&code=c1&state=${url.searchParams.get("state")}`), true);
  assert.equal(xert.connected, true);
  const body = calls[0].body;
  assert.equal(calls[0].url, "https://xert.example/oauth/token");
  assert.equal(body.get("grant_type"), "authorization_code");
  assert.equal(body.get("client_id"), "openradlr");
  assert.equal(body.get("code"), "c1");
  // The verifier the challenge was made from.
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.get("code_verifier"))));
  assert.equal(base64url(digest), url.searchParams.get("code_challenge"));
});

test("completeLogin ignores other addresses and refuses a state this browser didn't start", async () => {
  const { xert, calls } = client([]);
  assert.equal(await xert.completeLogin("https://ride.example/?strava=connected"), false);
  await xert.loginUrl();
  await assert.rejects(xert.completeLogin(`${REDIRECT}&code=c1&state=forged`), /login_state/);
  await assert.rejects(xert.completeLogin(`${REDIRECT}&error=access_denied`), /access_denied/);
  assert.equal(calls.length, 0);
  assert.equal(xert.connected, false);
});

test("API calls carry the token and refresh it once on 401", async () => {
  const { xert, calls } = await connected([
    reply(401, { error: "invalid_token" }),
    reply(200, { access_token: "a2", refresh_token: "r2", expires_in: 3600 }),
    reply(200, { success: true, signature: { ftp: 280, hie: 20, pp: 1000 } }),
  ]);
  const info = await xert.trainingInfo();
  assert.equal(info.signature.ftp, 280);
  assert.equal(calls[0].headers.authorization, "Bearer a1");
  assert.equal(calls[1].body.get("grant_type"), "refresh_token");
  assert.equal(calls[1].body.get("refresh_token"), "r1");
  assert.equal(calls[2].headers.authorization, "Bearer a2");
});

test("an expired token is refreshed before the call; a failed refresh disconnects", async () => {
  let time = 1_000_000;
  const { xert, calls } = await connected([reply(400, { error: "invalid_grant" })], { access_token: "a1", refresh_token: "r1", expires_in: 3600 }, { now: () => time });
  time += 3600 * 1000;
  await assert.rejects(xert.trainingInfo(), (error) => error.status === 401);
  assert.equal(calls[0].url, "https://xert.example/oauth/token");
  assert.equal(xert.connected, false);
});

test("today is the day marked today in the Daily Summary", async () => {
  const { xert } = await connected([reply(200, { success: true, training_status: "Fresh", days: [{ date: "2026-11-11", today: false }, { date: "2026-11-12", today: true, remaining: { xss: 30 } }] })]);
  const summary = await xert.today();
  assert.equal(summary.day.date, "2026-11-12");
  assert.equal(summary.training_status, "Fresh");
});

test("setFreshness posts the value; server errors carry its message", async () => {
  const { xert, calls } = await connected([reply(422, { success: false, message: "Freshness feedback isn't used with a training plan forecast." })]);
  await assert.rejects(xert.setFreshness("Tired"), /training plan forecast/);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].body.get("value"), "Tired");
});

test("the workout of the day is downloaded from this Xert server as .zwo", async () => {
  const { xert, calls } = await connected([
    reply(200, { success: true, wotd: { name: "Hour of Power", url: "https://app.internal/oauth/workout-download/abc.zwo" } }),
    reply(200, "<workout_file/>"),
  ]);
  assert.deepEqual(await xert.workoutOfTheDay(), { name: "Hour of Power", zwo: "<workout_file/>" });
  assert.equal(calls[0].url, "https://xert.example/oauth/training_info?format=zwo");
  assert.equal(calls[1].url, "https://xert.example/oauth/workout-download/abc.zwo");
  assert.equal(calls[1].headers.authorization, "Bearer a1");
});

test("no workout of the day is null", async () => {
  const { xert } = await connected([reply(200, { success: true, wotd: { name: "None", type: "None" } })]);
  assert.equal(await xert.workoutOfTheDay(), null);
});

test("upload sends the FIT file and returns the activity's page", async () => {
  const { xert, calls } = await connected([
    reply(200, { success: true, json: { files: [{ name: "ride.fit", id: "p1", url: "https://xert.example/activities/p1" }] } }),
    reply(200, { success: true, json: { files: [{ name: "ride.fit", error: "Error uploading file" }] } }),
  ]);
  assert.equal(await xert.upload(new Uint8Array([1, 2, 3]), "OpenRadlr · Rolling Hills"), "https://xert.example/activities/p1");
  assert.equal(calls[0].url, "https://xert.example/oauth/upload");
  assert.equal(calls[0].body.get("name"), "OpenRadlr · Rolling Hills");
  assert.equal(calls[0].body.get("file").size, 3);
  await assert.rejects(xert.upload(new Uint8Array([1]), "x"), /Error uploading file/);
});

test("calls without a login fail with 401 and send nothing", async () => {
  const { xert, calls } = client([]);
  await assert.rejects(xert.trainingInfo(), (error) => error.status === 401);
  assert.equal(calls.length, 0);
});
