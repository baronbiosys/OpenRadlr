/** Text for the Xert integration (docs/xert.md): pure, so it is tested without a page. */

import { t } from "../i18n/i18n.js";
import { formatDuration, formatNumber, kgToDisplay, weightUnit } from "../util/format.js";

/** Xert's freshness feedback: the values the API takes, and the key of each one's label. */
export const FRESHNESS = [
  ["Very fresh", "xert.freshness.veryFresh"], // i18n-ok: API value
  ["Fresh", "xert.freshness.fresh"], // i18n-ok: API value
  ["Tired", "xert.freshness.tired"], // i18n-ok: API value
  ["Very tired", "xert.freshness.veryTired"], // i18n-ok: API value
];

const round = (value) => formatNumber(Math.round(value));

/** "TP 280 W · HIE 20 kJ · PP 1000 W" from oauth/training_info's signature. */
export function signatureLine(signature) {
  if (!signature) return "";
  return t("xert.signature", { tp: round(signature.ftp), hie: formatNumber(Math.round(signature.hie * 10) / 10), pp: round(signature.pp) });
}

/** "xert4 · 62 kg" (in the rider's units) from oauth/user. */
export function userLine(user) {
  if (!user?.username) return "";
  return user.weight > 0 ? `${user.username} · ${formatNumber(kgToDisplay(user.weight))} ${weightUnit()}` : user.username;
}

/** A workout's XSS ({total, low, high, peak}) as Xert shows it: whole total and low, tenths for high and peak. */
export function workoutXss(workout) {
  const value = (key) => Math.max(0, Number(workout?.xss?.[key]) || 0);
  return { total: round(value("total")), low: round(value("low")), high: tenths(value("high")), peak: tenths(value("peak")) };
}

const tenths = (value) => formatNumber(Math.round(value * 10) / 10);

/**
 * Xert's three XSS buckets (Magic Buckets), as Xert's remote player shows them: each bucket's target is the day's
 * target from the Daily Summary, and it fills with what's done today, before this ride and in it, up to full.
 * `day` is the Daily Summary's day, `metrics` the engine's (null before the first sample).
 */
export function buckets(day, metrics) {
  return ["low", "high", "peak"].map((key) => {
    const target = Math.max(0, day?.daily?.[key] ?? 0);
    const done = Math.max(0, day?.completed?.[key] ?? 0) + Math.max(0, metrics?.xss?.[key] ?? 0);
    return {
      key,
      target: target > 0 ? tenths(target) : "–",
      done: tenths(done),
      fraction: target > 0 ? Math.min(1, done / target) : 0,
      full: target > 0 && done >= target,
    };
  });
}

/** HUD values from the engine's metrics; dashes until the first sample. */
export function hudValues(metrics) {
  if (!metrics) return { mpa: "–", xss: "–", xssr: "–" };
  return { mpa: round(metrics.mpa), xss: round(metrics.xss.total), xssr: round(metrics.xssr) };
}

/** The label of each Magic Buckets state the engine reports. */
const MAGIC_STATES = {
  START: "ride.xmb.start", // i18n-ok: engine state
  WARMUP: "ride.xmb.warmup", // i18n-ok: engine state
  READY: "ride.xmb.ready", // i18n-ok: engine state
  INTERVAL: "ride.xmb.interval", // i18n-ok: engine state
  RECOVERY: "ride.xmb.recovery", // i18n-ok: engine state
  EASY: "ride.xmb.easy", // i18n-ok: engine state
  COOLDOWN: "ride.xmb.cooldown", // i18n-ok: engine state
  FINISHED: "ride.xmb.finished", // i18n-ok: engine state
  ENDURANCE: "ride.xmb.endurance", // i18n-ok: engine state
};

/**
 * Magic Buckets guidance for the HUD, from the engine's magicBuckets(): the state, the power to ride (endurance power
 * while the engine has no other target), intervals done of the total, the challenge level against the level intervals
 * work up to, and the time left (in recovery: the recovery's). Dashes before the first second.
 */
export function magicGuide(magic) {
  if (!magic) return { state: t("ride.xmb.start"), kind: "start", power: "–", intervals: "–", level: "–", timeLeft: "–" };
  // An interval that reached its challenge level stays INTERVAL in the engine, with recovery power as its target (the
  // engine then recalculates recoveryPower, so compare with the interval's power) and the recovery's time set: the
  // rider sees what to do now. In an interval's first second the target is still the previous state's, without one.
  const state = magic.state === "INTERVAL" && magic.target < magic.intervalPower && magic.recoveryTimeLeft > 0 ? "RECOVERY" : magic.state;
  const recovering = state === "RECOVERY";
  // The engine targets 0.01 W for "no power": a recovery with no low XSS to spare is a coast (0 W); elsewhere it
  // means the engine has no target yet (the first second of a cool-down), so endurance power.
  const power = magic.target > 1 ? magic.target : recovering ? 0 : magic.endurancePower;
  return {
    state: t(MAGIC_STATES[state] ?? "ride.xmb.start"),
    kind: state.toLowerCase(),
    power: power > 0 || recovering ? round(power) : "–",
    intervals: magic.intervalsTotal >= 1 ? `${magic.intervalsDone}/${Math.max(magic.intervalsDone, Math.floor(magic.intervalsTotal))}` : "–",
    level: `${tenths(magic.challengeLevel)} / ${tenths(magic.challengeTarget)}`,
    timeLeft: formatDuration(recovering ? magic.recoveryTimeLeft : magic.timeLeft),
  };
}

/**
 * Xert's MPA gauge, as the remote player draws it: the arc's pink part is the engine's `energyLeft` (full when fresh,
 * before the first second too). `over`: riding above MPA, which the remote player marks in purple.
 */
export function mpaGauge(metrics, signature, power) {
  if (!signature) return { fraction: 1, mpa: "–", over: false, tp: "–", pp: "–" };
  const mpa = metrics?.mpa ?? signature.pp;
  return { fraction: Math.min(1, Math.max(0, metrics?.energyLeft ?? 1)), mpa: round(mpa), over: Number(power) > mpa, tp: round(signature.ftp), pp: round(signature.pp) };
}
