// Walk sessions: totals that survive pad counter resets and page reloads,
// heart-rate statistics, and the walk history.
//
// Pure functions over plain JSON-safe objects, so a walk can be saved to
// localStorage and restored after iOS reloads the page. No DOM and no clock:
// callers pass times in (epoch milliseconds).
//
// The pad reports cumulative distance, time and energy since ITS session
// began. A walk therefore records the pad's counters at the walk's start
// (offset) and adds up segments: when the pad's elapsed time goes backwards,
// the pad reset its counters, so the segment so far is banked (base) and
// counting restarts from zero.

const FIELDS = ['distKm', 'timeSec', 'kcal'];

// A Start/Stop shorter than this is a test, not a walk.
export const MIN_SAVED_WALK_SEC = 60;
// A belt standing still this long ends the walk (e.g. stopped from the remote).
export const IDLE_END_MS = 2 * 60 * 1000;
// A saved walk older than this is filed to history instead of resumed.
export const RESUME_MAX_AGE_MS = 6 * 60 * 60 * 1000;
export const HISTORY_LIMIT = 500;
// A gap between heart-rate readings longer than this counts only this long,
// so a dropout does not credit minutes of a stale value.
const HR_GAP_CAP_MS = 5000;
const MIN_PLAUSIBLE_BPM = 40;
const MAX_PLAUSIBLE_BPM = 220;

const zeros = () => ({ distKm: 0, timeSec: 0, kcal: 0 });
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const nonNegative = (value) => finite(value) && value >= 0;

/**
 * Starts a walk at `startedAt` for `profile` (an id, or null), offset by the
 * pad counters known right now.
 */
export function newWalk(startedAt, padValues = {}, profile = null) {
  const at = zeros();
  for (const f of FIELDS) if (nonNegative(padValues[f])) at[f] = padValues[f];
  return {
    version: 1,
    startedAt,
    savedAt: startedAt,
    profile,
    base: zeros(),
    offset: { ...at },
    last: { ...at },
    hr: { weightedSum: 0, weightMs: 0, zoneMs: 0, max: 0, lastAt: null, lastBpm: null },
  };
}

/** Folds one pad telemetry record into the walk. Mutates and returns it. */
export function applyTelemetry(walk, values) {
  const time = values.timeSec;
  if (nonNegative(time) && time < walk.last.timeSec) {
    // The pad's counters went backwards: bank this segment, start a new one.
    for (const f of FIELDS) walk.base[f] += Math.max(0, walk.last[f] - walk.offset[f]);
    walk.offset = zeros();
    walk.last = zeros();
  }
  for (const f of FIELDS) if (nonNegative(values[f])) walk.last[f] = values[f];
  return walk;
}

/** Distance (km), time (s) and energy (kcal) walked so far. */
export function walkTotals(walk) {
  const total = (f) => walk.base[f] + Math.max(0, walk.last[f] - walk.offset[f]);
  return {
    distKm: Math.round(total('distKm') * 1000) / 1000,
    timeSec: Math.round(total('timeSec')),
    kcal: Math.round(total('kcal')),
  };
}

/**
 * Adds one heart-rate reading. Each reading holds until the next arrives, so
 * the gap since the previous reading is credited to the PREVIOUS value, capped
 * so a dropout cannot credit minutes of a stale value. Implausible readings
 * break the series rather than count.
 */
export function addHeartRate(walk, bpm, at, zone) {
  const hr = walk.hr;
  if (!finite(bpm) || bpm < MIN_PLAUSIBLE_BPM || bpm > MAX_PLAUSIBLE_BPM) {
    hr.lastAt = null;
    return walk;
  }
  if (hr.lastAt !== null) {
    const held = hr.lastBpm;
    const dt = Math.min(Math.max(0, at - hr.lastAt), HR_GAP_CAP_MS);
    hr.weightedSum += held * dt;
    hr.weightMs += dt;
    if (zone && held >= zone.low && held <= zone.high) hr.zoneMs += dt;
  }
  hr.max = Math.max(hr.max, bpm);
  hr.lastAt = at;
  hr.lastBpm = bpm;
  return walk;
}

/** The history record for a walk that ended at `endedAt`. */
export function summarizeWalk(walk, endedAt, zone) {
  const totals = walkTotals(walk);
  const hr = walk.hr;
  return {
    id: walk.startedAt,
    startedAt: walk.startedAt,
    endedAt,
    durationSec: totals.timeSec > 0 ? totals.timeSec : Math.max(0, Math.round((endedAt - walk.startedAt) / 1000)),
    distKm: totals.distKm,
    kcal: totals.kcal,
    avgHr: hr.weightMs > 0 ? Math.round(hr.weightedSum / hr.weightMs) : null,
    maxHr: hr.max > 0 ? hr.max : null,
    hrSec: Math.round(hr.weightMs / 1000),
    zoneSec: zone && hr.weightMs > 0 ? Math.round(hr.zoneMs / 1000) : null,
    zone: zone ? { low: zone.low, high: zone.high } : null,
    profile: typeof walk.profile === 'string' ? walk.profile : null,
  };
}

export const isWorthSaving = (record) => record.durationSec >= MIN_SAVED_WALK_SEC;

const isTotals = (o) => !!o && FIELDS.every((f) => nonNegative(o[f]));

/**
 * Reads a saved walk. Storage is a boundary: anything malformed is reported,
 * never trusted. Returns { walk, stale } or { walk: null }.
 */
export function parseActiveWalk(text, now) {
  let walk;
  try {
    walk = JSON.parse(text);
  } catch {
    return { walk: null };
  }
  const hr = walk && walk.hr;
  const valid = walk && walk.version === 1 && finite(walk.startedAt) &&
    isTotals(walk.base) && isTotals(walk.offset) && isTotals(walk.last) &&
    hr && nonNegative(hr.weightedSum) && nonNegative(hr.weightMs) &&
    nonNegative(hr.zoneMs) && nonNegative(hr.max);
  if (!valid) return { walk: null };
  // Heart-rate weighting restarts after a reload: the gap is unknown.
  hr.lastAt = null;
  const savedAt = finite(walk.savedAt) ? walk.savedAt : walk.startedAt;
  return { walk, stale: now - savedAt > RESUME_MAX_AGE_MS };
}

const optionalNumber = (value) => value === null || finite(value);

function isRecord(r) {
  return !!r && finite(r.id) && finite(r.startedAt) && finite(r.endedAt) &&
    nonNegative(r.durationSec) && nonNegative(r.distKm) && nonNegative(r.kcal) &&
    optionalNumber(r.avgHr) && optionalNumber(r.maxHr) && optionalNumber(r.zoneSec) &&
    (r.profile === undefined || r.profile === null || typeof r.profile === 'string');
}

/** Reads saved history, keeping only well-formed records, newest first. */
export function parseHistory(text) {
  if (!text) return [];
  let list;
  try {
    list = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list.filter(isRecord).sort((a, b) => b.startedAt - a.startedAt).slice(0, HISTORY_LIMIT);
}

/** History with `record` added (replacing any record with the same id). */
export function addToHistory(history, record) {
  return [record, ...history.filter((r) => r.id !== record.id)]
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, HISTORY_LIMIT);
}

/**
 * The walks belonging to `profileId`. Walks saved before profiles existed
 * have none and belong to the default profile.
 */
export const recordsFor = (history, profileId, defaultId) =>
  history.filter((r) => (r.profile || defaultId) === profileId);

/** Local midnight on the Monday of the week containing `now`. */
export function weekStart(now) {
  const day = new Date(now);
  const sinceMonday = (day.getDay() + 6) % 7;
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() - sinceMonday);
  return day.getTime();
}

/** Totals for the walks that started this week (Monday to Sunday, local). */
export function weekSummary(history, now) {
  const from = weekStart(now);
  const walks = history.filter((r) => r.startedAt >= from);
  const sum = (pick) => walks.reduce((acc, r) => acc + (pick(r) || 0), 0);
  return {
    walks: walks.length,
    distKm: Math.round(sum((r) => r.distKm) * 100) / 100,
    durationSec: sum((r) => r.durationSec),
    kcal: sum((r) => r.kcal),
    zoneSec: sum((r) => r.zoneSec),
    hrSec: sum((r) => (r.zoneSec === null ? 0 : r.hrSec)),
  };
}
