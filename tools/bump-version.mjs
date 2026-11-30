// Usage: npm run bump -- <build-id>      e.g. npm run bump -- b22-cache-safe
//
// Stamps the build id into app.js's BUILD constant, the page's entry points
// and every relative import, so a deploy changes all of them together. See
// tools/versioning.mjs for why.

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBuildId, stampText } from './versioning.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const build = process.argv[2];

if (!isBuildId(build)) {
  console.error('usage: npm run bump -- <build-id>   (lowercase letters, digits, dashes; e.g. b22-cache-safe)');
  process.exit(1);
}

function jsFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return jsFiles(path);
    return entry.name.endsWith('.js') ? [path] : [];
  });
}

const targets = [
  { path: join(ROOT, 'index.html'), kind: 'html' },
  { path: join(ROOT, 'app.js'), kind: 'js' },
  ...jsFiles(join(ROOT, 'js')).map((path) => ({ path, kind: 'js' })),
];

let changed = 0;
for (const { path, kind } of targets) {
  const before = readFileSync(path, 'utf8');
  const after = stampText(before, kind, build);
  if (after !== before) {
    writeFileSync(path, after);
    changed += 1;
    console.log('stamped ' + relative(ROOT, path));
  }
}
console.log(`build ${build}: ${changed} file(s) updated`);
