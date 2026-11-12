import { test } from "node:test";
import assert from "node:assert/strict";
import { XertLive, loadXertEngine } from "../public/js/ride/xertLive.js";
import { hudValues, signatureLine, todayLine } from "../public/js/view/xertView.js";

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
      return { mpa: 1000 - this.samples.length, xss: this.samples.length / 10, xssr: 60 };
    }
    delete() {
      this.deleted = true;
    }
  }
  return { RideEngine, engines };
}

test("the engine is loaded from the Xert server's SDK address", async () => {
  const imported = [];
  const sdk = await loadXertEngine("https://xert.example", {
    importModule: async (src) => {
      imported.push(src);
      return { default: async () => "sdk" };
    },
  });
  assert.equal(sdk, "sdk");
  assert.deepEqual(imported, ["https://xert.example/sdk/v0/xert-sdk.js"]);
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
  assert.deepEqual(hudValues({ mpa: 812.6, xss: 45.2, xssr: 71.5 }), { mpa: "813", xss: "45", xssr: "72" });
});

test("the signature and today's summary read as one line each", () => {
  assert.equal(signatureLine({ ftp: 279.6, hie: 19.96, pp: 1000.2 }), "TP 280 W · HIE 20 kJ · PP 1,000 W");
  assert.equal(signatureLine(null), "");
  const summary = { training_status: "Fresh", day: { daily: { xss: 58.4 }, remaining: { xss: 12.6 } } };
  assert.equal(todayLine(summary), "Today: 13 of 58 XSS to go · Fresh");
  assert.equal(todayLine({ day: { daily: { xss: 40 }, remaining: { xss: -5 } } }), "Today: 0 of 40 XSS to go");
  assert.equal(todayLine({ day: null }), "");
});
