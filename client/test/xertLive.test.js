import { test } from "node:test";
import assert from "node:assert/strict";
import { BreakthroughWatch, XertLive, loadXertEngine } from "../public/js/ride/xertLive.js";
import { confettiPieces } from "../public/js/view/confetti.js";
import { buckets, hudValues, magicGuide, mpaGauge, signatureLine, userLine, workoutXss } from "../public/js/view/xertView.js";

/** Stands in for the Xert engine: records what it's given. */
function fakeSdk() {
  const engines = [];
  class RideEngine {
    constructor(...signature) {
      this.signature = signature;
      this.samples = [];
      this.deleted = false;
      engines.push(this);
    }
    push(t, watts) {
      if (this.samples.length && t <= this.samples.at(-1)[0]) return false;
      this.samples.push([t, watts]);
      return true;
    }
    metrics() {
      return { mpa: 1000 - this.samples.length, xss: { total: this.samples.length / 10, low: this.samples.length / 10, high: 0, peak: 0 }, xssr: 60 };
    }
    setTargets(...targets) {
      this.targets = targets;
    }
    magicBuckets() {
      return { state: "WARMUP", seconds: this.samples.length };
    }
    delete() {
      this.deleted = true;
    }
  }
  return { RideEngine, engines };
}

test("the engine is loaded from the signed address Xert gives", async () => {
  const imported = [];
  const sdk = await loadXertEngine("https://xert.example/sdk/v0/xert-sdk.js?expires=1&signature=abc", {
    importModule: async (src) => {
      imported.push(src);
      return { default: async () => "sdk" };
    },
  });
  assert.equal(sdk, "sdk");
  assert.deepEqual(imported, ["https://xert.example/sdk/v0/xert-sdk.js?expires=1&signature=abc"]);
});

test("a ride starts from the signature and is fed seconds and watts", () => {
  const sdk = fakeSdk();
  const live = new XertLive(sdk, { pp: 1000, ftp: 280, hie: 20 });
  assert.deepEqual(sdk.engines[0].signature, [1000, 280, 20]);
  assert.equal(live.push(5000, 250).mpa, 999);
  // A sample the engine skips keeps the last metrics; missing power counts as zero.
  assert.equal(live.push(5000, 300).mpa, 999);
  live.push(6000, undefined);
  assert.deepEqual(sdk.engines[0].samples, [[5, 250], [6, 0]]);
  live.dispose();
  assert.equal(sdk.engines[0].deleted, true);
  assert.equal(live.push(7000, 200).mpa, 998);
});

test("HUD values are whole numbers, dashes before the first sample", () => {
  assert.deepEqual(hudValues(null), { mpa: "–", xss: "–", xssr: "–" });
  assert.deepEqual(hudValues({ mpa: 812.6, xss: { total: 45.2, low: 40, high: 5, peak: 0.2 }, xssr: 71.5 }), { mpa: "813", xss: "45", xssr: "72" });
});

test("the signature, the account and a workout's XSS read as one line each", () => {
  assert.equal(signatureLine({ ftp: 279.6, hie: 19.96, pp: 1000.2 }), "TP 280 W · HIE 20 kJ · PP 1,000 W");
  assert.equal(signatureLine(null), "");
  assert.equal(userLine({ username: "xert4", weight: 62 }), "xert4 · 62 kg");
  assert.equal(userLine({ username: "xert4" }), "xert4");
  assert.equal(userLine(null), "");
  assert.deepEqual(workoutXss({ xss: { total: 61.2, low: 54.07, high: 5.54, peak: 1.61 } }), { total: "61", low: "54", high: "5.5", peak: "1.6" });
});

test("the buckets fill with today's XSS, before and during the ride, up to the day's target", () => {
  const day = { daily: { low: 118, high: 16.4, peak: 5.2 }, completed: { low: 20, high: 0, peak: 0 } };
  assert.deepEqual(buckets(day, null), [
    { key: "low", target: "118", done: "20", fraction: 20 / 118, full: false },
    { key: "high", target: "16.4", done: "0", fraction: 0, full: false },
    { key: "peak", target: "5.2", done: "0", fraction: 0, full: false },
  ]);
  const [low, high, peak] = buckets(day, { xss: { total: 22.4, low: 5.34, high: 17, peak: 0.06 } });
  assert.equal(low.done, "25.3");
  assert.deepEqual([high.fraction, high.full], [1, true]);
  assert.equal(peak.done, "0.1");
});

test("a bucket without a target stays empty", () => {
  const [low] = buckets({ daily: { low: 0 }, completed: {} }, { xss: { total: 12, low: 12, high: 0, peak: 0 } });
  assert.deepEqual(low, { key: "low", target: "–", done: "12", fraction: 0, full: false });
  assert.equal(buckets(null, null).length, 3);
});

test("Magic Buckets starts from what's left of today's targets, and reports after each second", () => {
  const sdk = fakeSdk();
  const live = new XertLive(sdk, { pp: 1432, ftp: 428, hie: 30.2 });
  live.push(1000, 200);
  assert.equal(live.magic, null);
  live.setTargets({ low: 118, high: 16.4, peak: 5.2 });
  assert.deepEqual(sdk.engines[0].targets, [118, 16.4, 5.2, 3]);
  live.push(2000, 200);
  assert.deepEqual(live.magic, { state: "WARMUP", seconds: 2 });
});

test("the guidance reads like Xert's Magic Buckets screen", () => {
  const magic = { state: "INTERVAL", target: 670.4, intervalPower: 670.4, endurancePower: 313, challengeLevel: 2.14, challengeTarget: 3.5, intervalsDone: 2, intervalsTotal: 61.8, recoveryTimeLeft: 57, timeLeft: 5955 };
  assert.deepEqual(magicGuide(magic), { state: "Interval", kind: "interval", power: "670", intervals: "2/61", level: "2.1 / 3.5", timeLeft: "1:39:15" });
  // In recovery, the recovery's power and time; outside it, no target means endurance power.
  const recovery = magicGuide({ ...magic, state: "RECOVERY", target: 181.6, recoveryTimeLeft: 71 });
  assert.deepEqual([recovery.state, recovery.power, recovery.timeLeft], ["Recovery", "182", "1:11"]);
  assert.equal(magicGuide({ ...magic, state: "COOLDOWN", target: 0 }).power, "313");
  assert.equal(magicGuide({ ...magic, state: "WARMUP", intervalsTotal: 0.4 }).intervals, "–");
  // An interval at its challenge level targets recovery power: it reads as a recovery.
  assert.equal(magicGuide({ ...magic, target: 85, recoveryPower: 92 }).state, "Recovery");
  // An interval's first second still has the previous state's target, and no recovery time: still an interval.
  assert.equal(magicGuide({ ...magic, target: 133, recoveryTimeLeft: 0 }).state, "Interval");
  // A recovery with nothing to spend on it targets 0.01 W: a coast.
  assert.deepEqual([magicGuide({ ...magic, target: 0.01 }).state, magicGuide({ ...magic, target: 0.01 }).power], ["Recovery", "0"]);
  assert.equal(magicGuide(null).power, "–");
});

test("the MPA gauge: full when fresh, the engine's energy left, purple above MPA", () => {
  const signature = { pp: 713, ftp: 178, hie: 11.5 };
  assert.deepEqual(mpaGauge(null, signature, 150), { fraction: 1, mpa: "713", over: false, tp: "178", pp: "713" });
  assert.deepEqual(mpaGauge({ mpa: 520.4, energyLeft: 0.75 }, signature, 600), { fraction: 0.75, mpa: "520", over: true, tp: "178", pp: "713" });
  assert.equal(mpaGauge({ mpa: 178, energyLeft: -0.01 }, signature, 100).fraction, 0);
  assert.equal(mpaGauge(null, null, 100).mpa, "–");
});

test("a breakthrough is power above MPA for 5 seconds in a row, once per stretch", () => {
  const watch = new BreakthroughWatch(5);
  const seconds = (pairs) => pairs.map(([power, mpa]) => watch.push(power, mpa));
  assert.deepEqual(seconds([[500, 480], [500, 470], [500, 460], [500, 455], [500, 450]]), [false, false, false, false, true]);
  assert.deepEqual(seconds([[500, 445], [500, 440]]), [false, false]);
  // Back under MPA: the next stretch counts from the start
  assert.deepEqual(seconds([[300, 440], [500, 430], [500, 425], [500, 420], [500, 415], [500, 410]]), [false, false, false, false, false, true]);
  // No data is not above MPA
  assert.equal(new BreakthroughWatch(1).push(undefined, 400), false);
});

test("confetti pieces fly from the middle in Xert's colours", () => {
  let n = 0;
  const pieces = confettiPieces(3, () => [0, 0.5, 0.99][n++ % 3]);
  assert.equal(pieces.length, 3);
  for (const piece of pieces) {
    assert.ok(Number.isFinite(piece.dx) && Number.isFinite(piece.dy) && piece.size >= 6 && piece.size <= 12);
    assert.match(piece.colour, /^#[0-9a-f]{6}$/);
  }
});
