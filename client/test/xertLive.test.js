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
    push(t, watts, ...terrain) {
      if (this.samples.length && t <= this.samples.at(-1)[0]) return false;
      this.samples.push([t, watts, ...terrain]);
      return true;
    }
    setWeight(kg) {
      this.weight = kg;
    }
    metrics() {
      return { mpa: 1000 - this.samples.length, xss: { total: this.samples.length / 10, low: this.samples.length / 10, high: 0, peak: 0 }, xssr: 60 };
    }
    setDay(...day) {
      this.day = day;
    }
    setLtp(watts) {
      this.ltp = watts;
    }
    magicBuckets() {
      return { state: this.magicState ?? "WARMUP", seconds: this.samples.length };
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
  const dash = { mpa: "–", xss: "–", xssr: "–", xep: "–", difficulty: "–", relativePower: "–", carbs: "–", fat: "–" };
  assert.deepEqual(hudValues(null), dash);
  const metrics = { mpa: 812.6, xss: { total: 45.2, low: 40, high: 5, peak: 0.2 }, xssr: 71.5, xep: 241.4, difficulty: 63.6, relativePower: 230.5, carbs: 52.2, fat: 11.8 };
  assert.deepEqual(hudValues(metrics), { mpa: "813", xss: "45", xssr: "72", xep: "241", difficulty: "64", relativePower: "231", carbs: "52", fat: "12" });
  // Relative power needs a grade: a dash until the engine has one.
  assert.equal(hudValues({ ...metrics, relativePower: null }).relativePower, "–");
});

test("the rider's weight and the road's grade go to the engine, for relative power", () => {
  const sdk = fakeSdk();
  const live = new XertLive(sdk, { pp: 1000, ftp: 280, hie: 20 }, 83);
  assert.equal(sdk.engines[0].weight, 83);
  live.push(1000, 250, 4.5);
  // Without a grade (the spin studio), power only.
  live.push(2000, 250, undefined);
  // The grade only: no speed, so relative power is what Xert's analysis of the upload gives.
  assert.deepEqual(sdk.engines[0].samples, [[1, 250, 4.5, null], [2, 250]]);
  assert.equal(new XertLive(sdk, { pp: 1000, ftp: 280, hie: 20 }).engine.weight, undefined);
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

test("Magic Buckets starts from today's targets and what's done, with the rider's LTP, and reports after each second", () => {
  const sdk = fakeSdk();
  const live = new XertLive(sdk, { pp: 1432, ftp: 428, hie: 30.2, ltp: 340 });
  assert.equal(sdk.engines[0].ltp, 340);
  live.push(1000, 200);
  assert.equal(live.magic, null);
  live.setDay({ daily: { low: 118, high: 16.4, peak: 5.2 }, completed: { low: 20, high: 1.5, peak: 0 } });
  assert.deepEqual(sdk.engines[0].day, [118, 16.4, 5.2, 20, 1.5, 0]);
  live.push(2000, 200);
  assert.deepEqual(live.magic, { state: "WARMUP", seconds: 2 });
});

test("the guidance reads like Xert's Garmin Magic Buckets screen", () => {
  const magic = { state: "INTERVAL", target: 670.4, intervalPower: 670.4, endurancePower: 313, challengeLevel: 2.14, recoverTo: 1, intervalsDone: 2, intervalsLeft: 12, intervalDuration: 27.4, timerValue: 19, timerLabel: "INT TIME" };
  assert.deepEqual(magicGuide(magic), { state: "Interval", kind: "interval", power: "670", intervals: "12 @ 27 s", level: "2.1 → 1", timerLabel: "Interval", timer: "0:19" });
  // The engine's state as it is: its interval target holds until it says RECOVERY.
  const recovery = magicGuide({ ...magic, state: "RECOVERY", target: 181.6, timerValue: 71, timerLabel: "REC DUR" });
  assert.deepEqual([recovery.state, recovery.power, recovery.timerLabel, recovery.timer], ["Recovery", "182", "Recovery left", "1:11"]);
  // The warm-up's timer is the XSS left, not a time.
  const warmup = magicGuide({ ...magic, state: "WARMUP", target: 313, recoverTo: 0, intervalsLeft: 0, timerValue: 6.24, timerLabel: "XSS LEFT" });
  assert.deepEqual([warmup.intervals, warmup.level, warmup.timerLabel, warmup.timer], ["–", "2.1", "XSS left", "6.2"]);
  assert.equal(magicGuide({ ...magic, state: "READY", timerValue: 5955, timerLabel: "TIME LEFT" }).timer, "1:39:15");
  assert.deepEqual([magicGuide(null).power, magicGuide(null).timerLabel], ["–", "Elapsed"]);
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
