/**
 * Xert's real-time model during a ride (docs/xert.md). The engine is a WebAssembly module the Xert server
 * serves (/sdk/v0/xert-sdk.js); it isn't part of this repository. It is fed the recorded power once per
 * second, with the road's grade, and gives Maximal Power Available (MPA), strain (XSS), the strain rate, XEP, difficulty,
 * carbohydrate and fat burned, and relative power.
 */

/** Loads the engine from the Xert server. `importModule` is injected for tests. */
/** Imports Xert's engine from `engineUrl`, the signed URL XertClient.engineUrl() gets (Xert serves it only to connected apps). */
export async function loadXertEngine(engineUrl, { importModule = (src) => import(src) } = {}) {
  const module = await importModule(engineUrl);
  return module.default({ print() {}, printErr() {} });
}

export class XertLive {
  /**
   * @param {{RideEngine: Function}} sdk  @param {{pp: number, ftp: number, hie: number, ltp?: number}} signature (hie in kJ)
   * @param {number} [weightKg] the rider's weight, for relative power
   */
  constructor(sdk, signature, weightKg) {
    this.engine = new sdk.RideEngine(signature.pp, signature.ftp, signature.hie);
    if (weightKg > 0) this.engine.setWeight(weightKg);
    // Magic Buckets' endurance and recovery power are shares of LTP.
    if (signature.ltp > 0) this.engine.setLtp?.(signature.ltp);
    this.metrics = null;
    this.magicOn = false;
    /** Magic Buckets guidance after the last second (see setTargets), or null. */
    this.magic = null;
  }

  /**
   * Starts Magic Buckets with the Daily Summary's day: today's targets (`daily`) and what was done earlier today
   * (`completed`), each {low, high, peak}. From then on the engine runs Xert's Magic Buckets each second, as Xert's
   * Garmin app does, and `magic` is its guidance.
   */
  setDay(day) {
    const daily = day.daily ?? {};
    const done = day.completed ?? {};
    this.engine?.setDay(daily.low ?? 0, daily.high ?? 0, daily.peak ?? 0, done.low ?? 0, done.high ?? 0, done.peak ?? 0);
    this.magicOn = true;
  }

  /**
   * One recorded sample: `t` in ms, power in W, and the road's grade in % when there is one (for relative power; no
   * speed, so it matches Xert's analysis of the uploaded ride). Returns the ride's metrics so far.
   */
  push(t, power, gradePercent) {
    const watts = Number.isFinite(power) ? power : 0;
    const kept = Number.isFinite(gradePercent) ? this.engine?.push(t / 1000, watts, gradePercent, null) : this.engine?.push(t / 1000, watts);
    if (kept) {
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
