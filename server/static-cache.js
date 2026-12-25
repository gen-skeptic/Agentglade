// Validators and compression for the site's own text files. Browsers revalidate
// scripts and styles on every page load (Cache-Control: no-cache), so an unchanged
// file is answered with 304 and a changed one is sent compressed. Each file is
// compressed once per version and kept in memory; the site is a few hundred KiB.
import fsp from 'node:fs/promises';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const brotli = promisify(zlib.brotliCompress), gzip = promisify(zlib.gzip);
const COMPRESSIBLE = /\.(?:html|css|js|json|webmanifest|svg|txt)$/;
const MIN_BYTES = 1024, MAX_BYTES = 1024 * 1024, MAX_ENTRIES = 200;

export const etagFor = (stat) => `W/"${stat.size.toString(36)}-${Math.trunc(stat.mtimeMs).toString(36)}"`;

/** Whether the browser's copy is current. If-None-Match wins over If-Modified-Since (RFC 9110). */
export function isFresh(headers, etag, mtime) {
  const match = headers['if-none-match'];
  if (match !== undefined) return match.trim() === '*' || match.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag.replace(/^W\//, ''));
  const since = Date.parse(headers['if-modified-since'] || '');
  return Number.isFinite(since) && Math.trunc(mtime.getTime() / 1000) * 1000 <= since;
}

/** The encoding to use for this request, or null. A coding with q=0 is refused by the client. */
export function chooseEncoding(accept = '') {
  const offered = new Map(String(accept).toLowerCase().split(',').map((part) => {
    const [name, ...params] = part.split(';').map((value) => value.trim());
    const q = params.find((value) => value.startsWith('q='));
    return [name, q ? Number(q.slice(2)) : 1];
  }));
  return ['br', 'gzip'].find((name) => offered.get(name) > 0) || null;
}

export function createCompressor() {
  const cache = new Map();
  return {
    applies: (file, size) => COMPRESSIBLE.test(file) && size >= MIN_BYTES && size <= MAX_BYTES,
    /** The compressed file. Concurrent first requests share one compression. */
    get(file, etag, encoding) {
      const key = `${encoding}:${file}`, hit = cache.get(key);
      if (hit?.etag === etag) return hit.body;
      const body = fsp.readFile(file).then((data) => encoding === 'br'
        ? brotli(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length } })
        : gzip(data, { level: 9 }));
      body.catch(() => { if (cache.get(key)?.body === body) cache.delete(key); });
      if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
      cache.set(key, { etag, body });
      return body;
    },
  };
}
