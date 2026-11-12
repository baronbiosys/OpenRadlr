/** Text for the Xert integration (docs/xert.md): pure, so it is tested without a page. */

import { t } from "../i18n/i18n.js";
import { formatNumber } from "../util/format.js";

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

/** Today's Daily Summary in one line: what's left of the day's XSS, and the training status. */
export function todayLine(summary) {
  const day = summary?.day;
  if (!day?.daily) return "";
  const parts = [t("xert.today", { remaining: round(Math.max(0, day.remaining?.xss ?? 0)), daily: round(day.daily.xss) })];
  if (summary.training_status) parts.push(summary.training_status);
  return parts.join(" · ");
}

/** HUD values from the engine's metrics; dashes until the first sample. */
export function hudValues(metrics) {
  if (!metrics) return { mpa: "–", xss: "–", xssr: "–" };
  return { mpa: round(metrics.mpa), xss: round(metrics.xss), xssr: round(metrics.xssr) };
}
