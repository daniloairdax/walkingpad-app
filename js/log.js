// Append-only in-memory log. Everything BLE-related funnels through here so a
// session can be copied off the phone in one piece.

const MAX_LINES = 2000;
const lines = [];
const listeners = new Set();

const stamp = () => new Date().toISOString().slice(11, 23);

function safeJson(value) {
  if (value instanceof Error) return value.name + ': ' + value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function log(tag, ...parts) {
  const msg = parts.map((p) => (typeof p === 'string' ? p : safeJson(p))).join(' ');
  lines.push(stamp() + ' [' + tag + '] ' + msg);
  if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
  for (const fn of listeners) fn(lines.length);
  return msg;
}

export function onLogChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const logText = () => lines.join('\n');
export const logSize = () => lines.length;

export function clearLog() {
  lines.length = 0;
  for (const fn of listeners) fn(0);
}
