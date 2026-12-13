import { test } from "node:test";
import assert from "node:assert/strict";
import { XertClient, base64url, pkcePair, workoutSegments } from "../public/js/net/xert.js";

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
  assert.equal(url.searchParams.get("scope"), "profile training:read training:write workouts:read activities:write live:read live:location live:control");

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
    reply(200, { signature: { ftp: 280, hie: 20, pp: 1000 } }),
  ]);
  const info = await xert.trainingInfo();
  assert.equal(info.signature.ftp, 280);
  assert.equal(calls[0].headers.authorization, "Bearer a1");
  assert.equal(calls[1].body.get("grant_type"), "refresh_token");
  assert.equal(calls[1].body.get("refresh_token"), "r1");
  assert.equal(calls[2].headers.authorization, "Bearer a2");
  assert.equal(calls[2].url, "https://xert.example/oauth/v2/training_info?sport=Cycling");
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
  const { xert, calls } = await connected([reply(200, { training_status: "Fresh", days: [{ date: "2026-11-11", today: false }, { date: "2026-11-12", today: true, remaining: { total: 30, low: 25, high: 4, peak: 1 } }] })]);
  const summary = await xert.today();
  assert.equal(summary.day.date, "2026-11-12");
  assert.equal(summary.training_status, "Fresh");
  assert.equal(calls[0].url, "https://xert.example/oauth/v2/training/targets?sport=Cycling");
});

test("setFreshness posts the value; server errors carry its message and code", async () => {
  const { xert, calls } = await connected([reply(422, { error: "invalid_request", message: "Freshness feedback isn't used with a training plan forecast." })]);
  await assert.rejects(xert.setFreshness("Tired"), (error) => /training plan forecast/.test(error.message) && error.code === "invalid_request" && error.status === 422);
  assert.equal(calls[0].url, "https://xert.example/oauth/v2/training/freshness");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].body.get("value"), "Tired");
  assert.equal(calls[0].body.get("sport"), "Cycling");
});

test("the connected user and a workout resolved for the rider", async () => {
  const { xert, calls } = await connected([
    reply(200, { username: "xert4", weight: 62 }),
    reply(200, { name: "Life in the Fast Lane", workout: [] }),
  ]);
  assert.equal((await xert.user()).username, "xert4");
  assert.equal((await xert.workout("fm/1")).name, "Life in the Fast Lane");
  assert.equal(calls[0].url, "https://xert.example/oauth/v2/user");
  assert.equal(calls[1].url, "https://xert.example/oauth/v2/workout/fm%2F1?sport=Cycling");
});

test("a Xert workout's sets become segments: ramps, repeats with rests, capped at 3 × FTP", () => {
  const sets = [
    { name: "First Warmup", duration: 480, power: 120, power_start: 90, power_end: 150, interval_count: 1 },
    { name: "Intervals", duration: 30, power: 300, interval_count: 2, power_rest: 100, duration_rest: 60 },
    { name: "Sprint", duration: 15, power: 700 },
    { name: "Cooldown", duration: 300, power: 90 },
    { name: "Nothing", duration: 0, power: 100 },
  ];
  assert.deepEqual(workoutSegments(sets, 200), [
    { durationS: 480, from: 0.45, to: 0.75, label: "First Warmup", kind: "warmup" },
    { durationS: 30, from: 1.5, to: 1.5, label: "Intervals", kind: "on" },
    { durationS: 60, from: 0.5, to: 0.5, label: "Intervals", kind: "off" },
    { durationS: 30, from: 1.5, to: 1.5, label: "Intervals", kind: "on" },
    { durationS: 60, from: 0.5, to: 0.5, label: "Intervals", kind: "off" },
    { durationS: 15, from: 3, to: 3, label: "Sprint", kind: "on" },
    { durationS: 300, from: 0.45, to: 0.45, label: "Cooldown", kind: "cooldown" },
  ]);
  assert.deepEqual(workoutSegments(undefined, 200), []);
});

test("upload sends the FIT file and returns the activity's page", async () => {
  const { xert, calls } = await connected([
    reply(200, { activity: { path: "p1", url: "https://xert.example/activities/p1", status: "processing" } }),
    reply(422, { error: "invalid_file", message: "The file couldn't be read as an activity." }),
  ]);
  assert.equal(await xert.upload(new Uint8Array([1, 2, 3]), "OpenRadlr · Rolling Hills"), "https://xert.example/activities/p1");
  assert.equal(calls[0].url, "https://xert.example/oauth/v2/upload");
  assert.equal(calls[0].body.get("name"), "OpenRadlr · Rolling Hills");
  assert.equal(calls[0].body.get("file").size, 3);
  await assert.rejects(xert.upload(new Uint8Array([1]), "x"), /couldn't be read as an activity/);
});

test("the engine's address comes from Xert, signed, with the token", async () => {
  const { xert, calls } = await connected([reply(200, { url: "https://xert.example/sdk/v0/xert-sdk.js?expires=1&signature=abc", version: "v0" })]);
  assert.equal(await xert.engineUrl(), "https://xert.example/sdk/v0/xert-sdk.js?expires=1&signature=abc");
  assert.equal(calls[0].url, "https://xert.example/oauth/v2/sdk");
  assert.equal(calls[0].headers.authorization, "Bearer a1");
});

test("calls without a login fail with 401 and send nothing", async () => {
  const { xert, calls } = client([]);
  await assert.rejects(xert.trainingInfo(), (error) => error.status === 401);
  assert.equal(calls.length, 0);
});
