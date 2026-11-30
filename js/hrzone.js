// Heart-rate zone pacing: zone maths and the rule for adjusting belt speed.
//
// Pure functions only - no Bluetooth, no DOM, no clock - so every rule that
// decides whether a motor under someone's feet changes speed is unit-tested.
//
// The pacer slows the belt when heart rate is above the zone and speeds it up
// when below, never above PACER.maxAutoKmh (nor the pad's own maximum). It
// never starts or stops the belt. When the heart-rate signal is missing or
// implausible it does nothing, which leaves the speed as it is - a sensor
// glitch must never be able to speed the belt up.

/**
 * Estimated maximum heart rate.
 * Men: Tanaka et al. (2001), 208 - 0.7 x age.
 * Women: Gulati et al. (2010), 206 - 0.88 x age.
 * Population estimates; an individual can differ by roughly 10 bpm.
 */
export function maxHeartRate(age, sex) {
  // In hundredths, so x.5 results (e.g. 208 - 0.7 x 35 = 183.5) round on
  // exact integers instead of on floating-point noise.
  const hundredths = sex === 'female' ? 20600 - 88 * age : 20800 - 70 * age;
  return Math.round(hundredths / 100);
}

// Whole percentages, not fractions: 175 * 0.7 is 122.49999... in floating
// point and rounds to 122, while 175 * 70 / 100 is exactly 122.5 and rounds
// to 123 as it should.
export const FAT_BURN = { lowPct: 60, highPct: 70 };

const percentOf = (value, pct) => Math.round((value * pct) / 100);

/** Fat-burn zone: 60-70% of estimated maximum heart rate. */
export function fatBurnZone(age, sex) {
  const max = maxHeartRate(age, sex);
  return { max, low: percentOf(max, FAT_BURN.lowPct), high: percentOf(max, FAT_BURN.highPct) };
}

export const PACER = {
  // Averaging window: one optical spike must not move the belt.
  windowMs: 10000,
  minReadings: 5,
  // No reading for this long means the signal is gone.
  staleMs: 8000,
  // Heart rate lags a speed change by 30-90 s, so wait before judging the
  // last change. It also caps the pad's beeping at one per interval.
  cooldownMs: 45000,
  // Increases are smaller than decreases: being surprised by a faster belt
  // is worse than by a slower one.
  stepDownKmh: 0.3,
  stepUpKmh: 0.2,
  // The pacer never raises the speed above this on its own.
  maxAutoKmh: 7.5,
  // Outside this a reading is a sensor fault, not a heart rate.
  minPlausibleBpm: 40,
  maxPlausibleBpm: 220,
};

const tenths = (kmh) => Math.round(kmh * 10) / 10;
const EPSILON = 1e-9;

/**
 * Decides what the pacer should do right now.
 *
 * @param {object} input
 * @param {{at: number, bpm: number, contact?: string}[]} input.readings  oldest first
 * @param {number} input.now           same clock as reading.at, in ms
 * @param {number} input.lastChangeAt  last speed change by pacer or user
 * @param {number} input.target        current target speed, km/h
 * @param {number} input.minSpeed      pad's minimum speed, km/h
 * @param {number} input.maxSpeed      pad's maximum speed, km/h
 * @param {number} input.low           zone floor, bpm
 * @param {number} input.high          zone ceiling, bpm
 * @param {boolean} input.beltRunning
 * @returns {{action: 'none'|'slow'|'speed-up', status: string, avg?: number,
 *   target?: number, waitMs?: number, ceiling?: number}}
 */
export function decideZoneSpeed(input, settings = PACER) {
  const { readings, now, lastChangeAt, target, minSpeed, maxSpeed, low, high, beltRunning } = input;

  if (!beltRunning) return { action: 'none', status: 'idle' };

  const latest = readings.length ? readings[readings.length - 1].at : -Infinity;
  const usable = readings.filter((r) =>
    now - r.at <= settings.windowMs &&
    r.bpm >= settings.minPlausibleBpm &&
    r.bpm <= settings.maxPlausibleBpm &&
    r.contact !== 'poor contact');

  if (now - latest > settings.staleMs || usable.length < settings.minReadings) {
    return { action: 'none', status: 'paused' };
  }

  const avg = Math.round(usable.reduce((sum, r) => sum + r.bpm, 0) / usable.length);
  if (avg >= low && avg <= high) return { action: 'none', status: 'in-range', avg };

  const waitMs = settings.cooldownMs - (now - lastChangeAt);

  if (avg > high) {
    if (target <= minSpeed + EPSILON) return { action: 'none', status: 'at-floor', avg };
    if (waitMs > 0) return { action: 'none', status: 'waiting', avg, waitMs };
    return {
      action: 'slow', status: 'slowing', avg,
      target: Math.max(minSpeed, tenths(target - settings.stepDownKmh)),
    };
  }

  // Below the zone.
  const ceiling = Math.min(maxSpeed, settings.maxAutoKmh);
  if (target >= ceiling - EPSILON) return { action: 'none', status: 'at-ceiling', avg, ceiling };
  if (waitMs > 0) return { action: 'none', status: 'waiting', avg, waitMs };
  return {
    action: 'speed-up', status: 'speeding', avg,
    target: Math.min(ceiling, tenths(target + settings.stepUpKmh)),
  };
}
