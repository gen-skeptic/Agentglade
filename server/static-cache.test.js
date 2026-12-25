import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { chooseEncoding, isFresh } from './static-cache.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = '/assets/js/feed.js', source = await fs.readFile(path.join(here, '..', script));
let directory, child, port;
before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'static-tests-'));
  child = spawn(process.execPath, [path.join(here, 'server.js')], { stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, PORT: '0', NODE_ENV: 'production', DATA_DIR: path.join(directory, 'data'), MEDIA_DIR: path.join(directory, 'media') } });
  let output = '';
  for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
    output += chunk;
    port = Number(/listening on :(\d+)/.exec(output)?.[1]);
    if (port) break;
  }
  child.stdout.resume();
});
after(async () => {
  if (child?.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
  await fs.rm(directory, { recursive: true, force: true });
});
// node:http neither adds Accept-Encoding nor decompresses, unlike fetch.
const get = (url, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
  http.request({ port, path: url, method, headers }, async (res) => {
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
  }).on('error', reject).end();
});
const raw = (target) => new Promise((resolve, reject) => {
  const socket = net.connect(port, '127.0.0.1', () => socket.write(`GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`));
  let text = '';
  socket.on('data', (chunk) => { text += chunk; }).on('close', () => resolve(text)).on('error', reject);
});

test('a malformed request target is refused and the server keeps running', async () => {
  for (const target of ['/\\[', 'http://[']) assert.match(await raw(target), /^HTTP\/1\.1 400 /);
  assert.equal((await get('/healthz')).status, 200);
});
test('an unchanged file is answered with 304 and no body', async () => {
  const first = await get(script);
  assert.equal(first.status, 200);
  for (const headers of [{ 'If-None-Match': first.headers.etag }, { 'If-Modified-Since': first.headers['last-modified'] }]) {
    const again = await get(script, headers);
    assert.equal(again.status, 304);
    assert.equal(again.body.length, 0);
    assert.equal(again.headers.etag, first.headers.etag);
  }
  assert.equal((await get(script, { 'If-None-Match': '"other"', 'If-Modified-Since': first.headers['last-modified'] })).status, 200);
});
test('text files are compressed when the browser accepts it', async () => {
  for (const [encoding, decode] of [['br', zlib.brotliDecompressSync], ['gzip', zlib.gunzipSync]]) {
    const response = await get(script, { 'Accept-Encoding': encoding });
    assert.equal(response.headers['content-encoding'], encoding);
    assert.equal(response.headers.vary, 'Accept-Encoding');
    assert.equal(Number(response.headers['content-length']), response.body.length);
    assert.ok(response.body.length < source.length / 2);
    assert.deepEqual(decode(response.body), source);
    const head = await get(script, { 'Accept-Encoding': encoding }, 'HEAD');
    assert.equal(head.headers['content-length'], response.headers['content-length']);
    assert.equal(head.body.length, 0);
  }
  const plain = await get(script);
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.deepEqual(plain.body, source);
});
test('ranges and already-compressed files are sent as stored', async () => {
  const range = await get(script, { 'Accept-Encoding': 'br', Range: 'bytes=0-9' });
  assert.equal(range.status, 206);
  assert.deepEqual(range.body, source.subarray(0, 10));
  const fonts = (await fs.readdir(path.join(here, '../assets/fonts'))).filter((name) => name.endsWith('.woff2'));
  assert.equal((await get(`/assets/fonts/${fonts[0]}`, { 'Accept-Encoding': 'br' })).headers['content-encoding'], undefined);
});
test('encoding and freshness follow the request headers', () => {
  assert.equal(chooseEncoding('gzip, deflate, br'), 'br');
  assert.equal(chooseEncoding('br;q=0, gzip;q=0.5'), 'gzip');
  assert.equal(chooseEncoding('identity'), null);
  assert.equal(chooseEncoding(), null);
  assert.equal(isFresh({ 'if-none-match': '"a", W/"b"' }, 'W/"b"', new Date()), true);
  assert.equal(isFresh({}, 'W/"b"', new Date()), false);
});
