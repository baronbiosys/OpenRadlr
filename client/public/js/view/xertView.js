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

/**
 * HUD values from the engine's metrics, whole numbers (XEP and relative power in W, carbs and fat in g; the captions
 * say so). Dashes until the first sample, and for relative power until there's a grade.
 */
export function hudValues(metrics) {
  if (!metrics) return { mpa: "–", xss: "–", xssr: "–", xep: "–", difficulty: "–", relativePower: "–", carbs: "–", fat: "–" };
  const rp = metrics.relativePower;
  return {
    mpa: round(metrics.mpa),
    xss: round(metrics.xss.total),
    xssr: round(metrics.xssr),
    xep: round(metrics.xep ?? 0),
    difficulty: round(metrics.difficulty ?? 0),
    relativePower: Number.isFinite(rp) ? round(rp) : "–",
    carbs: round(metrics.carbs ?? 0),
    fat: round(metrics.fat ?? 0),
  };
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

/** The label of each timer the engine reports (as Xert's Garmin app shows them). */
const MAGIC_TIMERS = {
  ELAPSED: "ride.xmb.timer.elapsed", // i18n-ok: engine label
  "XSS LEFT": "ride.xmb.timer.xssLeft", // i18n-ok: engine label
  "TIME LEFT": "ride.xmb.timer.timeLeft", // i18n-ok: engine label
  "INT TIME": "ride.xmb.timer.intTime", // i18n-ok: engine label
  "REC DUR": "ride.xmb.timer.recDur", // i18n-ok: engine label
};

/**
 * Magic Buckets guidance for the HUD, from the engine's magicBuckets(), as Xert's Garmin app shows it: the state, the
 * power to ride, the intervals still to do at their planned length ("12 @ 27 s"), the challenge level and the level the
 * recovery goes back to, and the engine's timer with its label (the warm-up's is XSS, the others time). The engine
 * decides the state: an interval ends only after 5 seconds in a row below 95% of TP. Dashes before the first second.
 */
export function magicGuide(magic) {
  if (!magic) return { state: t("ride.xmb.start"), kind: "start", power: "–", intervals: "–", level: "–", timerLabel: t("ride.xmb.timer.elapsed"), timer: "–" };
  const xssTimer = magic.timerLabel === "XSS LEFT"; // i18n-ok: engine label
  return {
    state: t(MAGIC_STATES[magic.state] ?? "ride.xmb.start"),
    kind: magic.state.toLowerCase(),
    power: magic.target >= 1 ? round(magic.target) : "–",
    intervals: magic.intervalsLeft >= 1 ? `${magic.intervalsLeft} @ ${round(magic.intervalDuration)} s` : "–",
    level: magic.recoverTo > 0 ? `${tenths(magic.challengeLevel)} → ${round(magic.recoverTo)}` : tenths(magic.challengeLevel),
    timerLabel: t(MAGIC_TIMERS[magic.timerLabel] ?? "ride.xmb.timer.timeLeft"),
    timer: xssTimer ? tenths(magic.timerValue) : formatDuration(magic.timerValue),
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
