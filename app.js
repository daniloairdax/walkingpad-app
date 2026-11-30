// UI wiring. All Bluetooth behaviour lives in js/*; this file only reacts to
// taps and renders state.

import { log, onLogChange, logText, logSize, clearLog } from './js/log.js';
import {
  hasWebBluetooth, probeDevice, parseCandidates, DEFAULT_CANDIDATES, shortUuid,
  canonicalUuid,
} from './js/ble.js';
import { connectPad } from './js/pad/index.js';
import { HeartRateMonitor } from './js/heartrate.js';
import { fatBurnZone, decideZoneSpeed, PACER } from './js/hrzone.js';

// Bump on every deploy. GitHub Pages caches for several minutes, so without a
// visible marker there is no way to tell a failed fix from a stale copy - which
// has already cost one debugging round trip.
const BUILD = 'b16-hr-zone';

const $ = (id) => document.getElementById(id);
const presetButtons = [...document.querySelectorAll('.btn-preset')];

let pad = null;
const hrm = new HeartRateMonitor();
// Replaced by the pad's own advertised range the moment one connects.
const DEFAULT_RANGE = { min: 1.0, max: 6.0, step: 0.1 };
let targetSpeed = DEFAULT_RANGE.min;
let beltRunning = false;

const range = () => (pad && pad.speedRange ? pad.speedRange : DEFAULT_RANGE);

// The single answer to "may the app command the pad right now?". Every
// control button and every write goes through this; connected alone is not
// enough, because Quiet mode connects without claiming control.
const canControl = () => !!pad && pad.connected && pad.hasControl;

/** Keeps a target on the pad's increment grid; 1.05 km/h is not a real target. */
const toGrid = (value) => {
  const { min, max, step } = range();
  const snapped = Math.round(value / step) * step;
  return Math.min(max, Math.max(min, Number(snapped.toFixed(2))));
};

const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (ch) => {
    if (ch === '&') return '&amp;';
    if (ch === '<') return '&lt;';
    if (ch === '>') return '&gt;';
    if (ch === '"') return '&quot;';
    return '&#39;';
  });

/* ── chrome ───────────────────────────────────────────── */

const menuBtn = $('menu-btn');
const navItems = [...document.querySelectorAll('.nav-item')];
const isNavOpen = () => document.body.classList.contains('nav-open');

function setNavOpen(open) {
  document.body.classList.toggle('nav-open', open);
  menuBtn.setAttribute('aria-expanded', String(open));
  if (open) {
    (navItems.find((item) => item.classList.contains('is-active')) || navItems[0]).focus();
  } else {
    menuBtn.focus();
  }
}

function showPanel(name) {
  for (const item of navItems) {
    const current = item.dataset.panel === name;
    item.classList.toggle('is-active', current);
    if (current) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
  for (const panel of document.querySelectorAll('.panel')) {
    panel.classList.toggle('is-active', panel.dataset.panel === name);
  }
}

menuBtn.addEventListener('click', () => setNavOpen(!isNavOpen()));
$('drawer-backdrop').addEventListener('click', () => setNavOpen(false));
for (const item of navItems) {
  item.addEventListener('click', () => {
    showPanel(item.dataset.panel);
    setNavOpen(false);
  });
}
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && isNavOpen()) setNavOpen(false);
});

function setBadge(el, text, kind) {
  el.textContent = text;
  el.className = 'badge' + (kind ? ' badge-' + kind : '');
}

function fail(scope, err) {
  // A dismissed device chooser is a normal outcome, not an error worth shouting about.
  if (err && err.name === 'NotFoundError') {
    log(scope, 'device chooser dismissed');
    return;
  }
  log(scope, 'ERROR', err);
  alert(scope + ': ' + (err && err.message ? err.message : String(err)));
}

/* ── environment check ────────────────────────────────── */

if (hasWebBluetooth()) {
  setBadge($('env-badge'), 'Web BLE ready', 'ok');
  log('env', 'build ' + BUILD + '; navigator.bluetooth present; ua=' + navigator.userAgent);
} else {
  setBadge($('env-badge'), 'no Web BLE', 'err');
  $('env-warning').hidden = false;
  for (const btn of document.querySelectorAll('.btn')) btn.disabled = true;
  $('log-copy').disabled = false;
  $('log-clear').disabled = false;
  log('env', 'build ' + BUILD + '; navigator.bluetooth MISSING; ua=' + navigator.userAgent);
}

/* ── screen wake lock ─────────────────────────────────── */

// A walk lasts far longer than the screen timeout. When the phone sleeps the
// stats are invisible and the page can be suspended, which drops the GATT
// link - and reconnecting makes the pad beep. Held only while connected, so
// the screen is never pinned on for no reason.
let wakeLock = null;

async function acquireWakeLock() {
  if (!('wakeLock' in navigator)) {
    log('ui', 'screen wake lock unsupported here; the screen may sleep mid-walk');
    return;
  }
  if (wakeLock) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => {
      wakeLock = null;
      log('ui', 'screen wake lock released');
    });
    log('ui', 'screen wake lock active');
  } catch (err) {
    // Refusal is normal when the page is backgrounded or the battery is low.
    log('ui', 'screen wake lock refused', err);
  }
}

async function releaseWakeLock() {
  if (!wakeLock) return;
  const held = wakeLock;
  wakeLock = null;
  try { await held.release(); } catch { /* already gone */ }
}

// A wake lock is dropped whenever the page is hidden, so it has to be retaken
// on return rather than assumed to survive.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (pad && pad.connected) acquireWakeLock();
});

/* ── treadmill ────────────────────────────────────────── */

const BELT_CONTROLS = ['pad-start', 'pad-stop'];

function renderPadConnection(connected) {
  $('pad-connect-any').disabled = connected;
  $('pad-monitor').disabled = connected;
  $('pad-connect').disabled = connected;
  $('pad-disconnect').disabled = !connected;
  for (const id of BELT_CONTROLS) $(id).disabled = !canControl();
  if (!connected) {
    cancelPendingSpeed();
    releaseWakeLock();
    lastSentSpeed = null;
    setBadge($('pad-state'), 'disconnected');
    beltRunning = false;
    for (const id of ['m-speed', 'm-dist', 'm-steps', 'm-time']) $(id).textContent = '—';
  }
  renderSpeed();
}

const mmss = (totalSec) => {
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return minutes + ':' + String(seconds).padStart(2, '0');
};

const show = (value, format) => (value === undefined || value === null ? '—' : format(value));

function handlePadStatus(status) {
  if (status.running !== undefined) {
    beltRunning = status.running;
    setBadge($('pad-state'), beltRunning ? 'belt running' : 'idle', beltRunning ? 'ok' : null);
  }
  $('m-speed').textContent = show(status.speedKmh, (v) => v.toFixed(1));
  $('m-dist').textContent = show(status.distKm, (v) => v.toFixed(2));
  $('m-steps').textContent = show(status.steps, String);
  $('m-time').textContent = show(status.timeSec, mmss);
  // A pad that reports heart rate itself still loses to a real strap.
  if (status.heartRate && !hrm.connected) {
    $('hr-bpm').textContent = String(status.heartRate);
    setBadge($('hr-state'), 'from pad', 'warn');
  }
}

// anyDevice lists every nearby device instead of only likely pads; it is the
// fallback offered inside the help panel.
async function connectPadFlow(anyDevice) {
  $('pad-connect').disabled = true;
  $('pad-connect-any').disabled = true;
  setBadge($('pad-state'), 'connecting…', 'warn');
  try {
    pad = await connectPad({
      anyDevice,
      monitorOnly: $('pad-monitor').checked,
    });
    targetSpeed = toGrid(pad.speedRange.min);
    pad.onStatus = handlePadStatus;
    pad.onDisconnect = () => { pad = null; renderPadConnection(false); };
    setBadge($('pad-proto'), pad.label + (pad.verified ? '' : ' · unverified'),
      pad.verified ? 'ok' : 'warn');
    setBadge($('pad-state'), 'idle', 'ok');
    renderPadConnection(true);
    acquireWakeLock();
  } catch (err) {
    pad = null;
    renderPadConnection(false);
    fail('pad', err);
  }
}

$('pad-connect').addEventListener('click', () => connectPadFlow(false));
$('pad-connect-any').addEventListener('click', () => connectPadFlow(true));

$('pad-disconnect').addEventListener('click', async () => {
  try {
    if (pad) await pad.disconnect();
  } catch (err) {
    fail('pad', err);
  }
  pad = null;
  renderPadConnection(false);
});

$('pad-start').addEventListener('click', async () => {
  if (!confirm('Start the belt at ' + targetSpeed.toFixed(1) + ' km/h?\n\nStand clear.')) return;
  try {
    cancelPendingSpeed();
    lastSentSpeed = null;
    await pad.start();
    beltRunning = true;
    noteUserSpeedChange();
    await sendTargetSpeed();
    setBadge($('pad-state'), 'belt running', 'ok');
  } catch (err) {
    fail('pad', err);
  }
});

$('pad-stop').addEventListener('click', async () => {
  try {
    cancelPendingSpeed();
    await pad.stop();
    beltRunning = false;
    lastSentSpeed = null;
    setBadge($('pad-state'), 'stopping…', 'warn');
  } catch (err) {
    fail('pad', err);
  }
});

function renderSpeed() {
  const { min, max } = range();
  const live = !!pad && pad.connected;
  const control = canControl();
  $('speed-target').textContent = targetSpeed.toFixed(1);
  $('speed-down').disabled = !control || targetSpeed <= min;
  $('speed-up').disabled = !control || targetSpeed >= max;
  for (const btn of presetButtons) {
    const preset = Number(btn.dataset.speed);
    btn.disabled = !control || preset < min || preset > max;
    btn.classList.toggle('is-active', Math.abs(preset - targetSpeed) < 0.001);
  }
  $('speed-range').textContent = live
    ? 'Pad accepts ' + min.toFixed(1) + '-' + max.toFixed(1) + ' km/h' +
      (pad.speedRangeKnown ? '' : ' (assumed)')
    : '';
}

// The pad beeps once per accepted command, so every write we avoid is a beep
// the user does not hear. Tapping +0.5 four times should be one write of the
// final value, not four writes on the way there.
const SPEED_DEBOUNCE_MS = 600;
let speedSendTimer = null;
let lastSentSpeed = null;

function cancelPendingSpeed() {
  if (speedSendTimer === null) return;
  clearTimeout(speedSendTimer);
  speedSendTimer = null;
}

async function sendTargetSpeed() {
  speedSendTimer = null;
  if (!canControl() || !beltRunning) return;
  // Re-sending a target the pad already holds buys nothing and costs a beep.
  if (lastSentSpeed !== null && Math.abs(lastSentSpeed - targetSpeed) < 0.001) {
    log('pad', 'target already ' + targetSpeed.toFixed(1) + ' km/h; no write sent');
    return;
  }
  try {
    await pad.setSpeed(targetSpeed);
    lastSentSpeed = targetSpeed;
  } catch (err) {
    fail('pad', err);
  }
}

function nudgeSpeed(delta) {
  targetSpeed = toGrid(targetSpeed + delta);
  noteUserSpeedChange();
  renderSpeed();
  if (!beltRunning) {
    log('pad', 'target now ' + targetSpeed.toFixed(1) + ' km/h (belt idle, not sent)');
    return;
  }
  // Coalesce a burst of taps into a single write of the final value.
  cancelPendingSpeed();
  speedSendTimer = setTimeout(sendTargetSpeed, SPEED_DEBOUNCE_MS);
}

$('speed-up').addEventListener('click', () => nudgeSpeed(0.5));

// One deliberate tap is one write, so presets skip the debounce; the dedupe
// in sendTargetSpeed still drops a preset the pad already holds.
function choosePreset(kmh) {
  cancelPendingSpeed();
  targetSpeed = toGrid(kmh);
  noteUserSpeedChange();
  renderSpeed();
  if (!beltRunning) {
    log('pad', 'target now ' + targetSpeed.toFixed(1) + ' km/h (belt idle, not sent)');
    return;
  }
  sendTargetSpeed();
}

for (const btn of presetButtons) {
  btn.addEventListener('click', () => choosePreset(Number(btn.dataset.speed)));
}
$('speed-down').addEventListener('click', () => nudgeSpeed(-0.5));

/* ── heart rate ───────────────────────────────────────── */

function renderHrConnection(connected) {
  if (!connected) hrReadings.length = 0;
  syncPacerAvailability();
  $('hr-connect-any').disabled = connected;
  $('hr-connect').disabled = connected;
  $('hr-disconnect').disabled = !connected;
  if (!connected) {
    setBadge($('hr-state'), 'disconnected');
    $('hr-bpm').textContent = '—';
    $('hr-bpm').classList.remove('is-live');
    $('hr-extra').textContent = ' ';
  }
}

hrm.onMeasurement = (reading) => {
  $('hr-bpm').textContent = String(reading.bpm);
  $('hr-bpm').classList.add('is-live');
  setBadge($('hr-state'), 'live', 'ok');
  const at = performance.now();
  hrReadings.push({ at, bpm: reading.bpm, contact: reading.contact });
  while (hrReadings.length && at - hrReadings[0].at > HR_KEEP_MS) hrReadings.shift();
  renderHrZone(reading.bpm);
  const bits = [];
  if (reading.contact) bits.push(reading.contact);
  if (reading.rr.length) bits.push('RR ' + reading.rr[reading.rr.length - 1] + ' ms');
  $('hr-extra').textContent = bits.join(' · ') || ' ';
};

hrm.onDisconnect = () => renderHrConnection(false);

async function connectHrFlow(anyDevice) {
  $('hr-connect').disabled = true;
  $('hr-connect-any').disabled = true;
  setBadge($('hr-state'), 'connecting…', 'warn');
  try {
    const name = await hrm.connect({ anyDevice });
    setBadge($('hr-state'), 'waiting for data', 'warn');
    renderHrConnection(true);
    log('hr', 'ready: ' + name);
  } catch (err) {
    renderHrConnection(false);
    fail('hr', err);
  }
}

$('hr-connect').addEventListener('click', () => connectHrFlow(false));
$('hr-connect-any').addEventListener('click', () => connectHrFlow(true));

$('hr-disconnect').addEventListener('click', async () => {
  try {
    await hrm.disconnect();
  } catch (err) {
    fail('hr', err);
  }
  renderHrConnection(false);
});

/* ── explorer ─────────────────────────────────────────── */

$('uuid-list').value = DEFAULT_CANDIDATES.join('\n');
$('uuid-reset').addEventListener('click', () => {
  $('uuid-list').value = DEFAULT_CANDIDATES.join('\n');
});

function renderProbe(report) {
  const out = $('explore-out');
  out.textContent = '';

  const header = document.createElement('div');
  header.className = 'svc';
  header.innerHTML =
    '<div class="svc-name">' + escapeHtml(report.name) + '</div>' +
    '<div class="chr">' + report.services.length + ' service(s) exposed</div>';
  out.append(header);

  for (const service of report.services) {
    const box = document.createElement('div');
    box.className = 'svc';
    const rows = ['<div class="svc-name">' + escapeHtml(service.label) + '</div>'];
    if (service.error) rows.push('<div class="chr">error: ' + escapeHtml(service.error) + '</div>');
    for (const chr of service.characteristics) {
      let line =
        '<div class="chr"><b>' + escapeHtml(chr.label) + '</b> [' +
        (chr.flags.join(', ') || 'none') + ']';
      if (chr.value) line += '<br>value: ' + escapeHtml(chr.value);
      if (chr.readError) line += '<br>read error: ' + escapeHtml(chr.readError);
      if (chr.subscribed) line += '<br>subscribed';
      if (chr.notifyError) line += '<br>subscribe error: ' + escapeHtml(chr.notifyError);
      rows.push(line + '</div>');
    }
    box.innerHTML = rows.join('');
    out.append(box);
  }
}

$('explore-run').addEventListener('click', async () => {
  const parsed = parseCandidates($('uuid-list').value);
  if (parsed.invalid.length) {
    log('probe', 'ignoring unparseable UUIDs: ' + parsed.invalid.join(', '));
  }
  if (!parsed.uuids.length) {
    alert('No valid service UUIDs in the list.');
    return;
  }

  const btn = $('explore-run');
  btn.disabled = true;
  btn.textContent = 'probing…';
  let device = null;
  try {
    log('probe', '--- probe start, ' + parsed.uuids.length + ' candidate service(s) ---');
    device = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: parsed.uuids,
    });
    const report = await probeDevice(device, {
      listenMs: $('explore-listen').checked ? 20000 : 0,
    });
    renderProbe(report);

    // An absent service is a finding, not a non-event: without saying so, a
    // short result looks like a failed probe rather than a definite "this
    // device does not offer that".
    const found = new Set(report.services.map((svc) => canonicalUuid(svc.uuid)));
    const absent = parsed.uuids.filter((uuid) => !found.has(uuid)).map(shortUuid);
    if (absent.length) {
      log('probe', 'probed for and CONFIRMED ABSENT: ' + absent.join(', '));
    }
    log('probe', '--- probe done ---');
  } catch (err) {
    fail('probe', err);
  } finally {
    if (device && device.gatt && device.gatt.connected) device.gatt.disconnect();
    btn.disabled = false;
    btn.textContent = 'Pick device & probe';
  }
});

/* ── heart-rate zone pacing ───────────────────────────── */

// Recent band readings on a monotonic clock, trimmed to what the pacer can
// use. Only the band feeds this: the pad's own heart-rate field reads 0.
const hrReadings = [];
const HR_KEEP_MS = 15000;
const ZONE_STORE_KEY = 'hrZone';
let zone = null;
// The running timer is the single truth for "the pacer is on"; the switch
// only mirrors it.
let pacerTimer = null;
let pacerLastChange = -Infinity;
let pacerOffBecauseBandLost = false;

// A speed change the user makes counts for the cooldown, so the pacer gives
// their heart rate time to respond instead of fighting them.
function noteUserSpeedChange() {
  pacerLastChange = performance.now();
}

function readZone() {
  const age = Number($('zone-age').value);
  const sex = $('zone-sex').value;
  if (!sex || !Number.isInteger(age) || age < 15 || age > 100) return null;
  return fatBurnZone(age, sex);
}

// Age and sex only, on this device only. The on/off switch is deliberately
// not remembered: the pacer starts every session switched off.
function saveZoneSettings() {
  try {
    localStorage.setItem(ZONE_STORE_KEY,
      JSON.stringify({ age: $('zone-age').value, sex: $('zone-sex').value }));
  } catch { /* storage unavailable: settings are simply not remembered */ }
}

function loadZoneSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(ZONE_STORE_KEY) || '{}');
    if (saved.age) $('zone-age').value = saved.age;
    if (saved.sex === 'male' || saved.sex === 'female') $('zone-sex').value = saved.sex;
  } catch { /* corrupt or unavailable: start blank */ }
}

function renderPacerStatus(text, kind) {
  const el = $('zone-status');
  el.textContent = text;
  el.className = 'zone-status' + (kind ? ' is-' + kind : '');
}

// Colours the live heart rate against the zone, in the Live card.
function renderHrZone(bpm) {
  const label = $('hr-zone');
  const big = $('hr-bpm');
  big.classList.remove('is-in-zone', 'is-above-zone');
  if (!zone) {
    label.textContent = '';
    return;
  }
  const band = 'Zone ' + zone.low + '–' + zone.high + ' bpm';
  if (bpm === undefined || !hrm.connected) {
    label.textContent = band;
    return;
  }
  if (bpm > zone.high) {
    label.textContent = band + ' · above zone';
    big.classList.add('is-above-zone');
  } else if (bpm < zone.low) {
    label.textContent = band + ' · below zone';
  } else {
    label.textContent = band + ' · in zone';
    big.classList.add('is-in-zone');
  }
}

// What the status line says while the pacer is off.
function pacerIdleStatus() {
  if (!hrm.connected) {
    return pacerOffBecauseBandLost
      ? ['Switched off because the heart-rate band disconnected. Speed was left as it is.', 'warn']
      : ['Connect a heart-rate band to use this.', null];
  }
  if (!zone) return ['', null];
  return ['Off. The app will not change speed on its own.', null];
}

// The switch is only usable with a zone AND a connected band. Called whenever
// either changes; losing the band switches a running pacer off.
function syncPacerAvailability() {
  if (hrm.connected) pacerOffBecauseBandLost = false;
  const available = !!zone && hrm.connected;
  $('zone-on').disabled = !available;
  if (!available) {
    if (pacerTimer !== null) {
      pacerOffBecauseBandLost = !hrm.connected;
      setPacerEnabled(false, hrm.connected ? 'zone cleared' : 'heart-rate band disconnected');
    }
    $('zone-on').checked = false;
  }
  if (pacerTimer === null) renderPacerStatus(...pacerIdleStatus());
}

function renderZone() {
  zone = readZone();
  $('zone-text').textContent = zone
    ? 'Fat-burn zone ' + zone.low + '–' + zone.high + ' bpm (60–70% of an estimated maximum of ' +
      zone.max + ').'
    : 'Enter your age and sex to calculate your zone.';
  const last = hrReadings.length ? hrReadings[hrReadings.length - 1].bpm : undefined;
  renderHrZone(last);
  syncPacerAvailability();
}

function describePacer(decision) {
  const band = zone.low + '–' + zone.high;
  const overMax = decision.avg !== undefined && decision.avg >= zone.max;
  const maxWarning = overMax
    ? ' Your heart rate is at or above your estimated maximum: slow down or stop.'
    : '';
  const above = decision.avg !== undefined && decision.avg > zone.high;
  switch (decision.status) {
    case 'idle':
      return ['Ready. Pacing starts when the belt is running.', null];
    case 'paused':
      return ['Paused: no reliable heart-rate signal, so the speed is left as it is.', 'warn'];
    case 'in-range':
      return ['Holding: ' + decision.avg + ' bpm, within ' + band + '.', 'ok'];
    case 'waiting':
      return [decision.avg + ' bpm, ' + (above ? 'above ' + zone.high : 'below ' + zone.low) +
        '. Giving your heart rate time to respond (' + Math.ceil(decision.waitMs / 1000) + ' s).' +
        maxWarning, overMax ? 'err' : above ? 'warn' : 'ok'];
    case 'slowing':
      return [decision.avg + ' bpm, above ' + zone.high + ': slowed to ' + targetSpeed.toFixed(1) +
        ' km/h.' + maxWarning, overMax ? 'err' : 'warn'];
    case 'speeding':
      return [decision.avg + ' bpm, below ' + zone.low + ': sped up to ' + targetSpeed.toFixed(1) +
        ' km/h.', 'ok'];
    case 'at-floor':
      return [decision.avg + ' bpm, still above ' + zone.high +
        ' at the slowest speed. Consider stopping the belt.' + maxWarning, 'err'];
    case 'at-ceiling':
      return [decision.avg + ' bpm, below ' + zone.low + ' at ' + decision.ceiling.toFixed(1) +
        ' km/h, the fastest the app will go on its own.', 'ok'];
    default:
      return ['', null];
  }
}

function evaluatePacer() {
  if (!zone || !hrm.connected) return;
  if (!canControl()) {
    renderPacerStatus('Waiting for the pad to be connected with control (not Quiet mode).', 'warn');
    return;
  }
  const now = performance.now();
  const decision = decideZoneSpeed({
    readings: hrReadings,
    now,
    lastChangeAt: pacerLastChange,
    target: targetSpeed,
    minSpeed: range().min,
    maxSpeed: range().max,
    low: zone.low,
    high: zone.high,
    beltRunning,
  });
  if (decision.action !== 'none') {
    const next = toGrid(decision.target);
    const reason = decision.action === 'slow'
      ? ' bpm above ' + zone.high + ': slowing '
      : ' bpm below ' + zone.low + ': speeding up ';
    log('pacer', decision.avg + reason + targetSpeed.toFixed(1) + ' to ' + next.toFixed(1) + ' km/h');
    cancelPendingSpeed();
    targetSpeed = next;
    pacerLastChange = now;
    renderSpeed();
    sendTargetSpeed();
  }
  renderPacerStatus(...describePacer(decision));
}

function setPacerEnabled(on, reason) {
  if (pacerTimer !== null) {
    clearInterval(pacerTimer);
    pacerTimer = null;
  }
  if (on) {
    log('pacer', 'on: keeping heart rate within ' + zone.low + '–' + zone.high +
      ' bpm; automatic speed-up stops at ' + PACER.maxAutoKmh.toFixed(1) + ' km/h');
    pacerTimer = setInterval(evaluatePacer, 1000);
    evaluatePacer();
  } else {
    log('pacer', 'off' + (reason ? ' (' + reason + ')' : ''));
  }
}

$('zone-age').addEventListener('input', () => { saveZoneSettings(); renderZone(); });
$('zone-sex').addEventListener('change', () => { saveZoneSettings(); renderZone(); });
$('zone-on').addEventListener('change', () => {
  setPacerEnabled($('zone-on').checked);
  syncPacerAvailability();
});

function initPacer() {
  // Browsers can restore a ticked switch on reload; the pacer must never
  // look switched on while its timer is not running.
  $('zone-on').checked = false;
  loadZoneSettings();
  renderZone();
}

/* ── help toggles ─────────────────────────────────────── */

for (const btn of document.querySelectorAll('.help-btn')) {
  btn.addEventListener('click', () => {
    const panel = $(btn.getAttribute('aria-controls'));
    const opening = panel.hidden;
    panel.hidden = !opening;
    btn.setAttribute('aria-expanded', String(opening));
  });
}

/* ── log tab ──────────────────────────────────────────── */

const logOut = $('log-out');
onLogChange(() => {
  setBadge($('log-count'), String(logSize()));
  logOut.textContent = logText();
  logOut.scrollTop = logOut.scrollHeight;
});

$('log-clear').addEventListener('click', () => clearLog());

$('log-copy').addEventListener('click', async () => {
  const text = logText();
  try {
    await navigator.clipboard.writeText(text);
    log('ui', 'log copied to clipboard');
  } catch {
    // The async clipboard is gated in some WebKit shims; fall back to a selection.
    const area = document.createElement('textarea');
    area.value = text;
    document.body.append(area);
    area.select();
    document.execCommand('copy');
    area.remove();
    log('ui', 'log copied via fallback');
  }
});

/* ── init ─────────────────────────────────────────────── */

$('build-tag').textContent = BUILD;
renderPadConnection(false);
renderHrConnection(false);
initPacer();
log('ui', 'ready');
