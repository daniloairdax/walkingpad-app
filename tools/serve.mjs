// Minimal static file server for local testing.
//
// http://localhost:<port> is a secure context, so Web Bluetooth works in
// Chrome/Edge on Windows without any certificate setup. Reaching this server
// from the phone over the LAN will NOT work for Bluetooth: that is a plain
// http:// origin, which Web Bluetooth refuses. Use GitHub Pages for the phone.

import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT = Number(process.env.PORT || 8080);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/** Resolves a URL path to a file inside ROOT, or null if it escapes ROOT. */
function resolveSafe(urlPath) {
  const decoded = decodeURIComponent(urlPath.split('?')[0]);
  const relative = normalize(decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, ''));
  if (relative.startsWith('..' + sep) || relative === '..') return null;
  const full = join(ROOT, relative);
  return full.startsWith(ROOT + sep) || full === ROOT ? full : null;
}

createServer(async (req, res) => {
  const target = resolveSafe(req.url || '/');
  if (!target) {
    res.writeHead(403).end('forbidden');
    return;
  }

  try {
    const info = await stat(target);
    const file = info.isDirectory() ? join(target, 'index.html') : target;
    const size = info.isDirectory() ? (await stat(file)).size : info.size;

    res.writeHead(200, {
      'content-type': TYPES[extname(file).toLowerCase()] || 'application/octet-stream',
      'content-length': size,
      'cache-control': 'no-store',
    });
    createReadStream(file).pipe(res);
    console.log(`200 ${req.url}`);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    console.log(`404 ${req.url}`);
  }
}).listen(PORT, () => {
  console.log(`serving ${ROOT}`);
  console.log(`open http://localhost:${PORT}  (Chrome or Edge, for Web Bluetooth)`);
});
