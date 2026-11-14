/**
 * Xert's real-time model during a ride (docs/xert.md). The engine is a WebAssembly module the Xert server
 * serves (/sdk/v0/xert-sdk.js); it isn't part of this repository. It is fed the recorded power once per
 * second and gives Maximal Power Available (MPA), strain (XSS) and the strain rate.
 */

/** Loads the engine from the Xert server. `importModule` is injected for tests. */
/** Imports Xert's engine from `engineUrl`, the signed URL XertClient.engineUrl() gets (Xert serves it only to connected apps). */
export async function loadXertEngine(engineUrl, { importModule = (src) => import(src) } = {}) {
  const module = await importModule(engineUrl);
  return module.default({ print() {}, printErr() {} });
}

export class XertLive {
  /** @param {{RideEngine: Function}} sdk  @param {{pp: number, ftp: number, hie: number}} signature (hie in kJ) */
  constructor(sdk, signature) {
    this.engine = new sdk.RideEngine(signature.pp, signature.ftp, signature.hie);
    this.metrics = null;
    this.magicOn = false;
    /** Magic Buckets guidance after the last second (see setTargets), or null. */
    this.magic = null;
  }

  /**
   * Starts Magic Buckets: the XSS still to collect today per bucket (the Daily Summary's `remaining`: {low, high, peak}) and the challenge level to
   * work at. From then on the engine runs Xert's Magic Buckets each second, and `magic` is its guidance.
   */
  setTargets(remaining, challengeLevel = 3) {
    this.engine?.setTargets(remaining.low ?? 0, remaining.high ?? 0, remaining.peak ?? 0, challengeLevel);
    this.magicOn = true;
  }

  /** One recorded sample: `t` in ms, power in W. Returns the ride's metrics so far. */
  push(t, power) {
    if (this.engine && this.engine.push(t / 1000, Number.isFinite(power) ? power : 0)) {
      this.metrics = this.engine.metrics();
      if (this.magicOn) this.magic = this.engine.magicBuckets();
    }
    return this.metrics;
  }

  dispose() {
    this.engine?.delete();
    this.engine = null;
  }
}

/**
 * A breakthrough: power above MPA for `seconds` recorded seconds in a row. `push` once per second; true on the
 * second it happens, once per stretch above MPA (power back at or below MPA starts a new one).
 */
export class BreakthroughWatch {
  constructor(seconds = 5) {
    this.seconds = seconds;
    this.streak = 0;
  }

  push(power, mpa) {
    if (!(Number.isFinite(power) && Number.isFinite(mpa) && power > mpa)) {
      this.streak = 0;
      return false;
    }
    this.streak += 1;
    return this.streak === this.seconds;
  }
}
