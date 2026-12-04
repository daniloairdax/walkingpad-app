// UI wiring. All Bluetooth behaviour lives in js/*; this file only reacts to
// taps and renders state.

import { log, onLogChange, logText, logSize, clearLog } from './js/log.js?v=b27-glass-start';
import {
  hasWebBluetooth, probeDevice, parseCandidates, DEFAULT_CANDIDATES, shortUuid,
  canonicalUuid,
} from './js/ble.js?v=b27-glass-start';
import { connectPad } from './js/pad/index.js?v=b27-glass-start';
import { createTrailScene } from './js/scene-coast.js?v=b27-glass-start';
import { HeartRateMonitor } from './js/heartrate.js?v=b27-glass-start';
import { fatBurnZone, decideZoneSpeed, PACER } from './js/hrzone.js?v=b27-glass-start';
import {
  newWalk, applyTelemetry, walkTotals, addHeartRate, summarizeWalk, isWorthSaving,
  parseActiveWalk, parseHistory, addToHistory, weekSummary, recordsFor, IDLE_END_MS,
} from './js/session.js?v=b27-glass-start';

// Bump on every deploy. GitHub Pages caches for several minutes, so without a
// visible marker there is no way to tell a failed fix from a stale copy - which
// has already cost one debugging round trip.
const BUILD = 'b27-glass-start';

const $ = (id) => document.getElementById(id);
const presetButtons = [...document.querySelectorAll('.preset')];
// Without Web Bluetooth (Safari, Firefox) nothing that connects may be enabled,
// whatever later renders decide.
const BLE = hasWebBluetooth();

let pad = null;
const hrm = new HeartRateMonitor();
// Replaced by the pad's own advertised range the moment one connects.
const DEFAULT_RANGE = { min: 1.0, max: 6.0, step: 0.1 };
// Every Start begins gently: on connecting and after every stop, the target
// returns here, so no one steps back onto a belt restarting at full pace.
const START_SPEED_KMH = 2.0;
let targetSpeed = START_SPEED_KMH;
// What the pad's telemetry says: moving or not. Drives pacing and writes.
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
  // "This week" depends on today's date, so refresh it on every visit.
  if (name === 'history') renderHistory();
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

// Header device icon: 'off' | 'busy' | 'on'. The ring is the visual state, so
// the accessible label carries the same information.
function renderDevice(btn, state, what) {
  btn.classList.toggle('is-busy', state === 'busy');
  btn.classList.toggle('is-on', state === 'on');
  btn.disabled = state === 'busy' || !BLE;
  const suffix = state === 'on' ? ': connected, tap to disconnect'
    : state === 'busy' ? ': connecting' : ': tap to connect';
  btn.setAttribute('aria-label', what + suffix);
}

// Bluefy rejects a dismissed device chooser with the bare number 2 instead of
// a NotFoundError (confirmed on Bluefy 3.9.3); both are a normal cancel.
const isChooserCancel = (err) => (!!err && err.name === 'NotFoundError') || err === 2;

function describeError(err) {
  if (err && typeof err === 'object' && 'name' in err) {
    return err.name + ': ' + err.message + (err.code !== undefined ? ' (code ' + err.code + ')' : '');
  }
  return typeof err + ' ' + String(err);
}

function fail(scope, err) {
  if (isChooserCancel(err)) {
    log(scope, 'device chooser dismissed (' + describeError(err) + ')');
    return;
  }
  log(scope, 'ERROR ' + describeError(err));
  alert(scope + ': ' + (err && err.message ? err.message : String(err)));
}

// Anything that escapes a handler still reaches the log.
window.addEventListener('error', (event) => {
  log('error', (event.message || 'script error') + ' at ' + (event.filename || '?') + ':' + (event.lineno || '?'));
});
window.addEventListener('unhandledrejection', (event) => {
  log('error', 'unhandled rejection: ' + describeError(event.reason));
});

/* ── environment check ────────────────────────────────── */

if (BLE) {
  log('env', 'build ' + BUILD + '; navigator.bluetooth present; ua=' + navigator.userAgent);
} else {
  $('env-warning').hidden = false;
  for (const btn of document.querySelectorAll('.btn, .dev, .ctl, .start')) btn.disabled = true;
  $('log-copy').disabled = false;
  $('log-clear').disabled = false;
  log('env', 'build ' + BUILD + '; navigator.bluetooth MISSING; ua=' + navigator.userAgent);
}

{
  const navigation = performance.getEntriesByType ? performance.getEntriesByType('navigation')[0] : null;
  const has = (fn) => BLE && typeof navigator.bluetooth[fn] === 'function';
  log('env', 'load type ' + (navigation ? navigation.type : 'unknown') +
    '; screen ' + screen.width + 'x' + screen.height + ', viewport ' + innerWidth + 'x' + innerHeight +
    ', ' + (matchMedia('(orientation: landscape)').matches ? 'landscape' : 'portrait') +
    '; home-screen app ' + !!(navigator.standalone || matchMedia('(display-mode: standalone)').matches) +
    '; wakeLock ' + ('wakeLock' in navigator) + ', getDevices ' + has('getDevices') +
    ', setScreenDimEnabled ' + has('setScreenDimEnabled') +
    '; timezone ' + Intl.DateTimeFormat().resolvedOptions().timeZone);
}

/* ── scenery ──────────────────────────────────────────── */

// The boardwalk moves at the pad's reported speed: still while the belt is
// stopped or no pad is connected, easing with the belt in between. With
// Reduce Motion set, it stays a still picture.
const scene = createTrailScene($('scene'));
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
let sceneSpeed = 0;

function setSceneSpeed(kmh) {
  sceneSpeed = kmh > 0 ? kmh : 0;
  scene.setSpeed(reduceMotion.matches ? 0 : sceneSpeed);
}

reduceMotion.addEventListener('change', () => setSceneSpeed(sceneSpeed));
scene.start();

/* ── clock ────────────────────────────────────────────── */

function renderClock() {
  $('clock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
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

// Page lifecycle in the log: how long the app was away and whether the
// Bluetooth links survived is exactly what explains iOS background trouble.
let hiddenAt = null;
document.addEventListener('visibilitychange', () => {
  const links = 'pad link ' + (pad && pad.connected ? 'up' : 'down') +
    ', band link ' + (hrm.connected ? 'up' : 'down') +
    ', walk ' + (activeWalk ? 'active' : 'none') + ', pacing ' + (pacerTimer !== null ? 'on' : 'off');
  if (document.visibilityState === 'hidden') {
    hiddenAt = Date.now();
    log('page', 'hidden; ' + links);
  } else {
    const away = hiddenAt === null ? '' : ' after ' + formatDuration(Math.round((Date.now() - hiddenAt) / 1000));
    log('page', 'visible again' + away + '; ' + links);
    hiddenAt = null;
  }
});
window.addEventListener('pagehide', (event) => log('page', 'pagehide, persisted ' + event.persisted));
window.addEventListener('pageshow', (event) => {
  if (event.persisted) log('page', 'shown again from the back-forward cache');
});

/* ── treadmill ────────────────────────────────────────── */

// The pad counts down for a few seconds after Start while its telemetry still
// reads 0 km/h. The one Start/Stop button must offer Stop throughout, so a
// recent Start command counts as running for the button.
const START_GRACE_MS = 10000;
let startCommandAt = -Infinity;
const beltLooksRunning = () => beltRunning || performance.now() - startCommandAt < START_GRACE_MS;

function renderBelt() {
  const btn = $('belt-btn');
  const control = canControl();
  const running = control && beltLooksRunning();
  btn.disabled = !control;
  btn.classList.toggle('is-running', running);
  $('belt-label').textContent = running ? 'Stop' : 'Start';
  btn.setAttribute('aria-label', running ? 'Stop the belt' : 'Start the belt');
}

function renderPadConnection(connected) {
  renderDevice($('pad-btn'), connected ? 'on' : 'off', 'Treadmill');
  $('pad-connect-any').disabled = connected || !BLE;
  $('pad-monitor').disabled = connected;
  if (!connected) {
    cancelPendingSpeed();
    releaseWakeLock();
    lastSentSpeed = null;
    beltRunning = false;
    startCommandAt = -Infinity;
    setBadge($('pad-proto'), 'not connected');
    $('m-speed').textContent = '--';
    setSceneSpeed(0);
    lastPadValues = {};
    renderTotals();
  }
  renderBelt();
  renderSpeed();
}

const show = (value, format) => (value === undefined || value === null ? '--' : format(value));

function handlePadStatus(status) {
  const wasRunning = beltRunning;
  if (status.running !== undefined) beltRunning = status.running;
  // However the belt stopped - app or remote - the next Start begins gently.
  if (wasRunning && !beltRunning && !beltLooksRunning()) resetTargetForNextStart();
  $('m-speed').textContent = show(status.speedKmh, (v) => v.toFixed(1));
  setSceneSpeed(status.speedKmh);
  lastPadValues = { distKm: status.distKm, timeSec: status.timeSec, kcal: status.energyKcal };
  trackWalk(status);
  renderTotals();
  // A pad that reports heart rate itself still loses to a real band.
  if (status.heartRate && !hrm.connected) $('hr-bpm').textContent = String(status.heartRate);
  renderBelt();
}

// anyDevice lists every nearby device instead of only likely pads; it is the
// fallback offered inside the settings help.
async function connectPadFlow(anyDevice) {
  renderDevice($('pad-btn'), 'busy', 'Treadmill');
  $('pad-connect-any').disabled = true;
  try {
    pad = await connectPad({
      anyDevice,
      monitorOnly: $('pad-monitor').checked,
    });
    targetSpeed = toGrid(START_SPEED_KMH);
    pad.onStatus = handlePadStatus;
    pad.onDisconnect = () => { pad = null; renderPadConnection(false); };
    setBadge($('pad-proto'),
      pad.label + (pad.monitorOnly ? ' · quiet' : '') + (pad.verified ? '' : ' · unverified'),
      pad.verified ? 'ok' : 'warn');
    renderPadConnection(true);
    // A restored walk must not be ended as idle the moment telemetry arrives.
    lastMovingAt = Date.now();
    acquireWakeLock();
  } catch (err) {
    pad = null;
    renderPadConnection(false);
    fail('pad', err);
  }
}

$('pad-btn').addEventListener('click', async () => {
  if (pad && pad.connected) {
    const warning = beltLooksRunning() ? '\n\nThe belt will keep running at its current speed.' : '';
    if (!confirm('Disconnect the treadmill?' + warning)) return;
    try {
      await pad.disconnect();
    } catch (err) {
      fail('pad', err);
    }
    pad = null;
    renderPadConnection(false);
    return;
  }
  connectPadFlow(false);
});

$('pad-connect-any').addEventListener('click', () => {
  setNavOpen(false);
  connectPadFlow(true);
});

async function startBelt() {
  if (!confirm('Start the belt at ' + targetSpeed.toFixed(1) + ' km/h?\n\nStand clear.')) {
    log('ui', 'start cancelled');
    return;
  }
  try {
    cancelPendingSpeed();
    lastSentSpeed = null;
    await pad.start();
    startCommandAt = performance.now();
    lastStopAt = -Infinity;
    beltRunning = true;
    if (!activeWalk) beginWalk();
    noteUserSpeedChange();
    await sendTargetSpeed();
  } catch (err) {
    fail('pad', err);
  }
  renderBelt();
}

// Stop never asks for confirmation: it has to act on the first tap.
async function stopBelt() {
  try {
    cancelPendingSpeed();
    await pad.stop();
    startCommandAt = -Infinity;
    beltRunning = false;
    lastSentSpeed = null;
    lastStopAt = Date.now();
    resetTargetForNextStart();
    endWalk('stopped');
  } catch (err) {
    fail('pad', err);
  }
  renderBelt();
}

$('belt-btn').addEventListener('click', () => {
  if (beltLooksRunning()) stopBelt();
  else startBelt();
});

function resetTargetForNextStart() {
  const start = toGrid(START_SPEED_KMH);
  if (Math.abs(targetSpeed - start) < 0.001) return;
  cancelPendingSpeed();
  targetSpeed = start;
  renderSpeed();
  log('ui', 'target back to ' + start.toFixed(1) + ' km/h for the next start');
}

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
    ? 'Pad accepts ' + min.toFixed(1) + '–' + max.toFixed(1) + ' km/h' +
      (pad.speedRangeKnown ? '' : ' (assumed)')
    : '';
}

// The pad beeps once per accepted command, so every write we avoid is a beep
// the user does not hear. Tapping +0.1 four times should be one write of the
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
  // Never while a stopped belt is still slowing down: it reports speed for a
  // few seconds, and a speed command then could restart it.
  if (!canControl() || !beltRunning || stoppedRecently()) return;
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
  log('ui', 'target ' + targetSpeed.toFixed(1) + ' km/h via ' + (delta > 0 ? '+' : '') + delta +
    (beltRunning ? '' : ' (belt idle, not sent)'));
  if (!beltRunning) return;
  // Coalesce a burst of taps into a single write of the final value.
  cancelPendingSpeed();
  speedSendTimer = setTimeout(sendTargetSpeed, SPEED_DEBOUNCE_MS);
}

// One deliberate tap is one write, so presets skip the debounce; the dedupe
// in sendTargetSpeed still drops a preset the pad already holds.
function choosePreset(kmh) {
  cancelPendingSpeed();
  targetSpeed = toGrid(kmh);
  noteUserSpeedChange();
  renderSpeed();
  log('ui', 'target ' + targetSpeed.toFixed(1) + ' km/h via preset' + (beltRunning ? '' : ' (belt idle, not sent)'));
  if (!beltRunning) return;
  sendTargetSpeed();
}

// Fine adjustment: 0.1 km/h per tap, the pad's own speed increment.
$('speed-up').addEventListener('click', () => nudgeSpeed(0.1));
$('speed-down').addEventListener('click', () => nudgeSpeed(-0.1));
for (const btn of presetButtons) {
  btn.addEventListener('click', () => choosePreset(Number(btn.dataset.speed)));
}

/* ── heart rate ───────────────────────────────────────── */

function renderHrConnection(connected) {
  if (!connected) hrReadings.length = 0;
  syncPacerAvailability();
  renderDevice($('hr-btn'), connected ? 'on' : 'off', 'Heart-rate band');
  $('hr-connect-any').disabled = connected || !BLE;
  if (!connected) {
    $('hr-tag').textContent = '';
    $('hr-bpm').textContent = '--';
    renderHrZone();
  }
}

hrm.onMeasurement = (reading) => {
  $('hr-bpm').textContent = String(reading.bpm);
  $('hr-tag').textContent = String(reading.bpm);
  const at = performance.now();
  hrReadings.push({ at, bpm: reading.bpm, contact: reading.contact });
  while (hrReadings.length && at - hrReadings[0].at > HR_KEEP_MS) hrReadings.shift();
  if (activeWalk) addHeartRate(activeWalk, reading.bpm, Date.now(), zone);
  renderHrZone(reading.bpm);
};

hrm.onDisconnect = () => renderHrConnection(false);

async function connectHrFlow(anyDevice) {
  renderDevice($('hr-btn'), 'busy', 'Heart-rate band');
  $('hr-connect-any').disabled = true;
  try {
    const name = await hrm.connect({ anyDevice });
    renderHrConnection(true);
    log('hr', 'ready: ' + name);
  } catch (err) {
    renderHrConnection(false);
    fail('hr', err);
  }
}

$('hr-btn').addEventListener('click', async () => {
  if (hrm.connected) {
    const warning = pacerTimer !== null ? '\n\nHeart-rate pacing will switch off.' : '';
    if (!confirm('Disconnect the heart-rate band?' + warning)) return;
    try {
      await hrm.disconnect();
    } catch (err) {
      fail('hr', err);
    }
    renderHrConnection(false);
    return;
  }
  connectHrFlow(false);
});

$('hr-connect-any').addEventListener('click', () => {
  setNavOpen(false);
  connectHrFlow(true);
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
let zone = null;
// The running timer is the single truth for "the pacer is on"; the switch
// only mirrors it.
let pacerTimer = null;
let pacerLastChange = -Infinity;
let pacerOffBecauseBandLost = false;
let lastPacerStatus = null;

// A speed change the user makes counts for the cooldown, so the pacer gives
// their heart rate time to respond instead of fighting them.
function noteUserSpeedChange() {
  pacerLastChange = performance.now();
}

// Built-in profiles: choosing one sets the age and sex the fat-burn zone is
// calculated from, and walk history is kept per profile.
const PROFILES = [
  { id: 'danilo', name: 'Danilo', age: 36, sex: 'male' },
  { id: 'aleksandra', name: 'Aleksandra', age: 29, sex: 'female' },
];
const DEFAULT_PROFILE = PROFILES[0];
const PROFILE_KEY = 'profile';
let profile = DEFAULT_PROFILE;

const readZone = () => fatBurnZone(profile.age, profile.sex);

// A walk belongs to the profile it started under, so the choice is locked
// while one is in progress.
function renderProfileLock() {
  $('profile').disabled = !!activeWalk;
}

function selectProfile(next, why) {
  profile = next;
  $('profile').value = next.id;
  writeStore(PROFILE_KEY, next.id);
  log('profile', next.name + ' (' + next.age + ', ' + next.sex + ')' + (why ? ' - ' + why : ''));
  renderZone();
  renderHistory();
}

function initProfiles() {
  const select = $('profile');
  for (const p of PROFILES) {
    const option = document.createElement('option');
    option.value = p.id;
    option.textContent = p.name;
    select.append(option);
  }
  const saved = readStore(PROFILE_KEY);
  profile = PROFILES.find((p) => p.id === saved) || DEFAULT_PROFILE;
  select.value = profile.id;
  // Age and sex used to be typed in; the profile replaces them.
  removeStore('hrZone');
  select.addEventListener('change', () => {
    const next = PROFILES.find((p) => p.id === select.value);
    if (next) selectProfile(next, 'chosen');
  });
}

// Full status in the settings drawer; the same text on the walk screen while
// pacing is on, so what the app is doing to the belt is always visible.
function renderPacerStatus(text, kind) {
  const status = $('zone-status');
  status.textContent = text;
  status.className = 'zone-status' + (kind ? ' is-' + kind : '');
  const line = $('pacer-line');
  line.textContent = text;
  line.className = 'pacer-line' + (kind ? ' is-' + kind : '');
  line.hidden = pacerTimer === null || !text;
}

// The ring is 270° of a 100-unit circle; heart rate maps onto it from a floor
// of 40 bpm up to the estimated maximum.
const RING_SPAN = 75;
const RING_FLOOR_BPM = 40;
const ringPos = (bpm) =>
  Math.min(1, Math.max(0, (bpm - RING_FLOOR_BPM) / (zone.max - RING_FLOOR_BPM))) * RING_SPAN;

// Colours the live heart rate against the zone and draws the zone band and
// heart-rate dot on the ring.
function renderHrZone(bpm) {
  const label = $('hr-zone');
  const big = $('hr-bpm');
  const band = $('ring-zone');
  const mark = $('ring-mark');
  big.classList.remove('is-in-zone', 'is-above-zone');
  mark.setAttribute('visibility', 'hidden');
  if (!zone) {
    label.textContent = '';
    band.setAttribute('stroke-dasharray', '0 100');
    return;
  }
  const start = ringPos(zone.low);
  const length = ringPos(zone.high) - start;
  band.setAttribute('stroke-dasharray', length.toFixed(2) + ' ' + (100 - length).toFixed(2));
  band.setAttribute('stroke-dashoffset', (-start).toFixed(2));
  if (bpm === undefined || !hrm.connected) {
    label.textContent = '';
    return;
  }
  mark.setAttribute('stroke-dashoffset', (-ringPos(bpm)).toFixed(2));
  mark.setAttribute('visibility', 'visible');
  if (bpm > zone.high) {
    label.textContent = 'above zone';
    big.classList.add('is-above-zone');
  } else if (bpm < zone.low) {
    label.textContent = 'below zone';
  } else {
    label.textContent = 'in zone';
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

let loggedZone = '';
function renderZone() {
  zone = readZone();
  const zoneKey = zone ? zone.low + '-' + zone.high + ' bpm (estimated max ' + zone.max + ')' : 'not set';
  if (zoneKey !== loggedZone) {
    log('zone', 'fat-burn zone ' + zoneKey);
    loggedZone = zoneKey;
  }
  $('zone-text').textContent = profile.name + ' (' + profile.age + ', ' + profile.sex + '): fat-burn zone ' +
    zone.low + '–' + zone.high + ' bpm, 60–70% of an estimated maximum of ' + zone.max + '.';
  const last = hrReadings.length ? hrReadings[hrReadings.length - 1].bpm : undefined;
  renderHrZone(last);
  syncPacerAvailability();
}

function describePacer(decision) {
  const band = zone.low + '–' + zone.high;
  const overMax = decision.bpm !== undefined && decision.bpm >= zone.max;
  const maxWarning = overMax
    ? ' Your heart rate is at or above your estimated maximum: slow down or stop.'
    : '';
  const above = decision.bpm !== undefined && decision.bpm > zone.high;
  switch (decision.status) {
    case 'idle':
      return ['Ready. Pacing starts when the belt is running.', null];
    case 'paused':
      return ['Paused: no reliable heart-rate signal, so the speed is left as it is.', 'warn'];
    case 'in-range':
      return ['Holding: ' + decision.bpm + ' bpm, within ' + band + '.', 'ok'];
    case 'waiting':
      return [decision.bpm + ' bpm, ' + (above ? 'above ' + zone.high : 'below ' + zone.low) +
        '. Giving your heart rate time to respond (' + Math.ceil(decision.waitMs / 1000) + ' s).' +
        maxWarning, overMax ? 'err' : above ? 'warn' : 'ok'];
    case 'slowing':
      return [decision.bpm + ' bpm, above ' + zone.high + ': slowed to ' + targetSpeed.toFixed(1) +
        ' km/h.' + maxWarning, overMax ? 'err' : 'warn'];
    case 'speeding':
      return [decision.bpm + ' bpm, below ' + zone.low + ': sped up to ' + targetSpeed.toFixed(1) +
        ' km/h.', 'ok'];
    case 'at-floor':
      return [decision.bpm + ' bpm, still above ' + zone.high +
        ' at the slowest speed. Consider stopping the belt.' + maxWarning, 'err'];
    case 'at-ceiling':
      return [decision.bpm + ' bpm, below ' + zone.low + ' at ' + decision.ceiling.toFixed(1) +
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
    beltRunning: beltRunning && !stoppedRecently(),
  });
  if (decision.action !== 'none') {
    const next = toGrid(decision.target);
    const reason = decision.action === 'slow'
      ? ' bpm above ' + zone.high + ': slowing '
      : ' bpm below ' + zone.low + ': speeding up ';
    log('pacer', decision.bpm + reason + targetSpeed.toFixed(1) + ' to ' + next.toFixed(1) + ' km/h' +
      (decision.far ? ' (far from zone: bigger, sooner step)' : ' (near zone: small step)'));
    cancelPendingSpeed();
    targetSpeed = next;
    pacerLastChange = now;
    renderSpeed();
    sendTargetSpeed();
  }
  if (decision.status !== lastPacerStatus) {
    log('pacer', 'status ' + decision.status +
      (decision.bpm !== undefined ? ', heart rate ' + decision.bpm + ' bpm' : '') +
      ', zone ' + zone.low + '-' + zone.high + ', target ' + targetSpeed.toFixed(1) + ' km/h' +
      (decision.waitMs !== undefined ? ', next change allowed in ' + Math.ceil(decision.waitMs / 1000) + ' s' : ''));
    lastPacerStatus = decision.status;
  }
  renderPacerStatus(...describePacer(decision));
}

function setPacerEnabled(on, reason) {
  if (pacerTimer !== null) {
    clearInterval(pacerTimer);
    pacerTimer = null;
  }
  lastPacerStatus = null;
  if (on) {
    log('pacer', 'on: keeping heart rate within ' + zone.low + '–' + zone.high +
      ' bpm; automatic speed-up stops at ' + PACER.maxAutoKmh.toFixed(1) + ' km/h');
    pacerTimer = setInterval(evaluatePacer, 1000);
    evaluatePacer();
  } else {
    log('pacer', 'off' + (reason ? ' (' + reason + ')' : ''));
  }
}

$('zone-on').addEventListener('change', () => {
  setPacerEnabled($('zone-on').checked);
  syncPacerAvailability();
});

function initPacer() {
  // Browsers can restore a ticked switch on reload; the pacer must never
  // look switched on while its timer is not running.
  $('zone-on').checked = false;
  renderZone();
}

/* ── walk sessions ────────────────────────────────────── */

// The walk in progress, saved every few seconds and whenever the page hides
// so an iOS reload can resume it, and the history of finished walks. Both
// live only in this browser's local storage.
const ACTIVE_WALK_KEY = 'walkActive';
const HISTORY_KEY = 'walkHistory';
const WALK_SAVE_MS = 5000;
let activeWalk = null;
let lastRecord = null;
let lastPadValues = {};
let lastMovingAt = 0;
let walkSaveTimer = null;
// After Stop the belt keeps moving for a few seconds while it slows down;
// that must not read as a new walk started from the remote.
const STOP_SETTLE_MS = 15000;
let lastStopAt = -Infinity;
const stoppedRecently = () => Date.now() - lastStopAt < STOP_SETTLE_MS;
const WALK_LOG_EVERY_MS = 30000;
let lastWalkLogAt = 0;
let history = [];

function readStore(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStore(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch (err) {
    log('walk', 'could not save ' + key, err);
  }
}

function removeStore(key) {
  try {
    localStorage.removeItem(key);
  } catch { /* nothing to remove */ }
}

const formatDuration = (totalSec) => {
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? hours + ':' + String(minutes).padStart(2, '0') + ':' + ss : minutes + ':' + ss;
};

const describeRecord = (record) =>
  formatDuration(record.durationSec) + ' · ' + record.distKm.toFixed(2) + ' km · ' + record.kcal + ' kcal';

// Distance, time and calories on the walk screen: the walk in progress, else
// the walk just finished, else whatever the pad reports.
function renderTotals() {
  let values = lastPadValues;
  if (activeWalk) values = walkTotals(activeWalk);
  else if (lastRecord) values = { distKm: lastRecord.distKm, timeSec: lastRecord.durationSec, kcal: lastRecord.kcal };
  $('m-dist').textContent = show(values.distKm, (v) => v.toFixed(2));
  $('m-time').textContent = show(values.timeSec, formatDuration);
  $('m-kcal').textContent = show(values.kcal, String);
}

function saveActiveWalk() {
  if (!activeWalk) return;
  activeWalk.savedAt = Date.now();
  writeStore(ACTIVE_WALK_KEY, JSON.stringify(activeWalk));
}

function startWalkSaving() {
  if (walkSaveTimer === null) walkSaveTimer = setInterval(saveActiveWalk, WALK_SAVE_MS);
}

function beginWalk() {
  activeWalk = newWalk(Date.now(), lastPadValues, profile.id);
  renderProfileLock();
  lastMovingAt = Date.now();
  lastRecord = null;
  $('last-walk').hidden = true;
  startWalkSaving();
  saveActiveWalk();
  log('walk', 'started');
}

function endWalk(reason) {
  if (!activeWalk) return;
  const record = summarizeWalk(activeWalk, Date.now(), zone);
  activeWalk = null;
  renderProfileLock();
  if (walkSaveTimer !== null) {
    clearInterval(walkSaveTimer);
    walkSaveTimer = null;
  }
  removeStore(ACTIVE_WALK_KEY);
  $('resume-banner').hidden = true;
  // The screen keeps showing the walk just finished, saved or not.
  lastRecord = record;
  if (!isWorthSaving(record)) {
    log('walk', 'ended (' + reason + '); under a minute, not saved');
    renderTotals();
    return;
  }
  history = addToHistory(history, record);
  writeStore(HISTORY_KEY, JSON.stringify(history));
  log('walk', 'saved (' + reason + '): ' + describeRecord(record));
  $('last-walk').textContent = 'Saved: ' + describeRecord(record) + ' · History';
  $('last-walk').hidden = false;
  renderTotals();
  renderHistory();
}

function logWalkSnapshot() {
  const totals = walkTotals(activeWalk);
  const hr = activeWalk.hr;
  let heart = '';
  if (hr.weightMs > 0) {
    heart = ' · avg ' + Math.round(hr.weightedSum / hr.weightMs) + ' bpm, max ' + hr.max +
      (zone ? ', ' + Math.round((hr.zoneMs * 100) / hr.weightMs) + '% in zone' : '');
  }
  log('walk', formatDuration(totals.timeSec) + ' · ' + totals.distKm.toFixed(2) + ' km · ' +
    totals.kcal + ' kcal' + heart + ' · target ' + targetSpeed.toFixed(1) + ' km/h');
}

// Called for every pad telemetry record.
function trackWalk(status) {
  const now = Date.now();
  if (!activeWalk) {
    // Started from the remote: the belt moves with no walk recorded yet.
    if (!(status.speedKmh > 0) || now - lastStopAt < STOP_SETTLE_MS) return;
    beginWalk();
  }
  if (lastPadValues.timeSec !== undefined && lastPadValues.timeSec < activeWalk.last.timeSec) {
    log('walk', 'pad counters went back (' + activeWalk.last.timeSec + ' s to ' + lastPadValues.timeSec +
      ' s); the earlier part of the walk is kept');
  }
  applyTelemetry(activeWalk, lastPadValues);
  $('resume-banner').hidden = true;
  if (now - lastWalkLogAt >= WALK_LOG_EVERY_MS) {
    logWalkSnapshot();
    lastWalkLogAt = now;
  }
  if (status.speedKmh > 0) {
    lastMovingAt = now;
  } else if (!beltLooksRunning() && now - lastMovingAt > IDLE_END_MS) {
    endWalk('belt idle for two minutes');
  }
}

function restoreWalk() {
  const raw = readStore(ACTIVE_WALK_KEY);
  if (!raw) return;
  const { walk, stale } = parseActiveWalk(raw, Date.now());
  if (!walk) {
    removeStore(ACTIVE_WALK_KEY);
    log('walk', 'the saved walk was unreadable and was discarded');
    return;
  }
  activeWalk = walk;
  renderProfileLock();
  // A restored walk brings its own profile back with it.
  const owner = PROFILES.find((p) => p.id === walk.profile);
  if (owner && owner !== profile) selectProfile(owner, 'restored walk belongs to this profile');
  if (stale) {
    endWalk('restored after more than six hours');
    return;
  }
  lastMovingAt = Date.now();
  startWalkSaving();
  const started = new Date(walk.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const totals = walkTotals(walk);
  $('resume-text').textContent = 'Walk from ' + started + ' restored: ' +
    formatDuration(totals.timeSec) + ' · ' + totals.distKm.toFixed(2) + ' km · ' + totals.kcal +
    ' kcal. Tap the treadmill icon to continue it.';
  $('resume-banner').hidden = false;
  renderTotals();
  log('walk', 'restored the walk from ' + started + ', last saved ' +
    formatDuration(Math.max(0, Math.round((Date.now() - walk.savedAt) / 1000))) + ' ago: ' +
    formatDuration(totals.timeSec) + ' · ' + totals.distKm.toFixed(2) + ' km · ' + totals.kcal + ' kcal');
}

function renderHistory() {
  const mine = recordsFor(history, profile.id, DEFAULT_PROFILE.id);
  const week = weekSummary(mine, Date.now());
  $('week-walks').textContent = String(week.walks);
  $('week-km').textContent = week.distKm.toFixed(1);
  $('week-time').textContent = formatDuration(week.durationSec);
  $('week-kcal').textContent = String(week.kcal);
  $('week-zone').textContent = week.hrSec > 0
    ? formatDuration(week.zoneSec) + ' in your fat-burn zone (' +
      Math.round((week.zoneSec * 100) / week.hrSec) + '% of the time your heart rate was measured).'
    : '';
  setBadge($('history-count'), String(mine.length));

  const list = $('history-list');
  list.textContent = '';
  for (const record of mine) {
    const started = new Date(record.startedAt);
    const when = document.createElement('b');
    when.textContent = started.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }) +
      ' · ' + started.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const duration = document.createElement('span');
    duration.textContent = formatDuration(record.durationSec);
    const top = document.createElement('div');
    top.className = 'h-top';
    top.append(when, duration);

    const bits = [record.distKm.toFixed(2) + ' km', record.kcal + ' kcal'];
    if (record.avgHr !== null) bits.push('♥ avg ' + record.avgHr + ', max ' + record.maxHr);
    if (record.zoneSec !== null && record.hrSec > 0) {
      bits.push(Math.round((record.zoneSec * 100) / record.hrSec) + '% in zone');
    }
    const sub = document.createElement('div');
    sub.className = 'h-sub';
    sub.textContent = bits.join(' · ');

    const item = document.createElement('li');
    item.append(top, sub);
    list.append(item);
  }
  $('history-empty').hidden = mine.length > 0;
  $('history-clear').disabled = mine.length === 0;
}

$('resume-end').addEventListener('click', () => endWalk('ended after restore'));
$('last-walk').addEventListener('click', () => showPanel('history'));
$('history-clear').addEventListener('click', () => {
  const mine = recordsFor(history, profile.id, DEFAULT_PROFILE.id);
  if (!confirm('Delete all ' + mine.length + ' of ' + profile.name + "'s saved walks? This cannot be undone.")) return;
  history = history.filter((r) => !mine.includes(r));
  writeStore(HISTORY_KEY, JSON.stringify(history));
  renderHistory();
  log('walk', profile.name + "'s history deleted");
});

// Save on the way out: iOS freezes or reloads a hidden page without warning.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') saveActiveWalk();
});
window.addEventListener('pagehide', saveActiveWalk);

function initSessions() {
  history = parseHistory(readStore(HISTORY_KEY));
  renderHistory();
  restoreWalk();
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
renderClock();
setInterval(renderClock, 15000);
renderPadConnection(false);
renderHrConnection(false);
initProfiles();
initPacer();
initSessions();
log('ui', 'ready');
