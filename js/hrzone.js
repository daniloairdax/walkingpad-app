// Heart-rate zone pacing: zone maths and the rule for adjusting belt speed.
//
// Pure functions only - no Bluetooth, no DOM, no clock - so every rule that
// decides whether a motor under someone's feet changes speed is unit-tested.
//
// The pacer slows the belt when heart rate is above the zone and speeds it up
// when below - more, and sooner, the further heart rate is from the zone -
// never above PACER.maxAutoKmh (nor the pad's own maximum). It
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
  // Heart rate is the MEDIAN of this window: responsive, yet one optical
  // glitch cannot move the belt the way it could skew a mean.
  windowMs: 5000,
  minReadings: 3,
  // No reading for this long means the signal is gone.
  staleMs: 8000,
  // At least this far from the zone counts as far: a bigger, sooner step.
  farBpm: 10,
  // Near the zone, steps are small and patient so heart rate (which lags a
  // speed change by 30-90 s) is not overshot; far from it, the response is
  // bigger and quicker. Slowing is never weaker than speeding up.
  up: { near: { stepKmh: 0.2, waitMs: 30000 }, far: { stepKmh: 0.5, waitMs: 20000 } },
  down: { near: { stepKmh: 0.3, waitMs: 30000 }, far: { stepKmh: 0.5, waitMs: 20000 } },
  // The pacer never raises the speed above this on its own.
  maxAutoKmh: 7.5,
  // Outside this a reading is a sensor fault, not a heart rate.
  minPlausibleBpm: 40,
  maxPlausibleBpm: 220,
};

const tenths = (kmh) => Math.round(kmh * 10) / 10;
const EPSILON = 1e-9;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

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
 * @returns {{action: 'none'|'slow'|'speed-up', status: string, bpm?: number,
 *   target?: number, waitMs?: number, ceiling?: number, far?: boolean}}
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

  const bpm = median(usable.map((r) => r.bpm));
  if (bpm >= low && bpm <= high) return { action: 'none', status: 'in-range', bpm };

  const since = now - lastChangeAt;

  if (bpm > high) {
    if (target <= minSpeed + EPSILON) return { action: 'none', status: 'at-floor', bpm };
    const far = bpm - high >= settings.farBpm;
    const tier = far ? settings.down.far : settings.down.near;
    if (since < tier.waitMs) return { action: 'none', status: 'waiting', bpm, waitMs: tier.waitMs - since, far };
    return {
      action: 'slow', status: 'slowing', bpm, far,
      target: Math.max(minSpeed, tenths(target - tier.stepKmh)),
    };
  }

  // Below the zone.
  const ceiling = Math.min(maxSpeed, settings.maxAutoKmh);
  if (target >= ceiling - EPSILON) return { action: 'none', status: 'at-ceiling', bpm, ceiling };
  const far = low - bpm >= settings.farBpm;
  const tier = far ? settings.up.far : settings.up.near;
  if (since < tier.waitMs) return { action: 'none', status: 'waiting', bpm, waitMs: tier.waitMs - since, far };
  return {
    action: 'speed-up', status: 'speeding', bpm, far,
    target: Math.min(ceiling, tenths(target + tier.stepKmh)),
  };
}
