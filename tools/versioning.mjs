// One build id, stamped into every URL a deploy changes together.
//
// GitHub Pages lets browsers cache each file for up to 10 minutes, and each
// file expires on its own. Without a shared version, a phone could run a new
// app.js against an old cached js/session.js; when the new code needs an
// export the old file lacks, the module graph fails to link and the app never
// starts. With the build id in every URL, a new build is a new set of
// addresses, none of which can be answered from an old cache.
//
// Used by tools/bump-version.mjs to stamp, and by the tests to verify that no
// reference is missing the id or carries a different one.

// Relative module specifiers: import ... from './x.js' and export ... from.
const JS_REF = /(\bfrom\s*)(['"])(\.{1,2}\/[^'"?]+?\.js)(?:\?v=([^'"]*))?\2/g;
// Entry points in the page.
const HTML_REF = /(\s(?:src|href)=")(app\.(?:js|css))(?:\?v=([^"]*))?"/g;
const BUILD_CONST = /const BUILD = '([^']*)';/;

export const isBuildId = (id) => /^[a-z0-9][a-z0-9-]*$/.test(id || '');

/** Every versionable reference in a file, with the version it carries (or null). */
export function findRefs(text, kind) {
  const pattern = kind === 'html' ? HTML_REF : JS_REF;
  const refs = [];
  for (const match of text.matchAll(pattern)) {
    if (kind === 'html') refs.push({ spec: match[2], version: match[3] ?? null });
    else refs.push({ spec: match[3], version: match[4] ?? null });
  }
  return refs;
}

/** The text with every reference (and the BUILD constant) set to `build`. */
export function stampText(text, kind, build) {
  if (kind === 'html') return text.replace(HTML_REF, (_, lead, spec) => `${lead}${spec}?v=${build}"`);
  return text
    .replace(JS_REF, (_, lead, quote, spec) => `${lead}${quote}${spec}?v=${build}${quote}`)
    .replace(BUILD_CONST, `const BUILD = '${build}';`);
}

/** The BUILD constant declared in app.js. */
export function declaredBuild(appJs) {
  const match = appJs.match(BUILD_CONST);
  return match ? match[1] : null;
}
