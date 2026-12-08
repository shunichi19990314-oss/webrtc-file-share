import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHUNK_SIZE,
  base64UrlEncode,
  base64UrlDecode,
  encodeSignal,
  decodeSignal,
  sha256Hex,
  makeMeta,
  validateMeta,
  splitIntoChunks,
  packChunk,
  unpackChunk,
  FileReceiver,
  formatBytes,
  formatSpeed,
  withTimeout,
} from '../share.js';

function pseudoRandomBytes(n, seed = 42) {
  const out = new Uint8Array(n);
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    out[i] = (s >>> 24) & 0xff;
  }
  return out;
}

test('base64url round-trips arbitrary bytes without padding or URL-unsafe chars', () => {
  for (const n of [0, 1, 2, 3, 4, 5, 100, 1000]) {
    const bytes = pseudoRandomBytes(n);
    const encoded = base64UrlEncode(bytes);
    assert.ok(!/[+/=]/.test(encoded), `unsafe char in ${encoded}`);
    assert.deepEqual([...base64UrlDecode(encoded)], [...bytes]);
  }
});

test('base64url decode rejects invalid characters', () => {
  assert.throws(() => base64UrlDecode('a+b/'), /Invalid base64url/);
  assert.throws(() => base64UrlDecode('###'), /Invalid base64url/);
});

test('signaling encode/decode round-trips an SDP offer object', () => {
  const offer = {
    type: 'offer',
    sdp: 'v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n',
  };
  const code = encodeSignal(offer);
  assert.ok(!/\s/.test(code));
  assert.deepEqual(decodeSignal(code), offer);
  // Whitespace-tolerant: pasting with a trailing newline still works.
  assert.deepEqual(decodeSignal(`  ${code}\n`), offer);
});

test('signaling decode rejects garbage', () => {
  assert.throws(() => decodeSignal('not-valid!!!'), /Invalid base64url/);
  assert.throws(() => decodeSignal(base64UrlEncode(new TextEncoder().encode('nope'))), /JSON/);
});

test('sha256Hex matches the known empty-string digest', async () => {
  const hex = await sha256Hex(new Uint8Array(0));
  assert.equal(hex, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('splitIntoChunks covers every byte exactly once', () => {
  const bytes = pseudoRandomBytes(CHUNK_SIZE * 2 + 123);
  const chunks = splitIntoChunks(bytes);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].data.length, CHUNK_SIZE);
  assert.equal(chunks[2].data.length, 123);
  const joined = new Uint8Array(bytes.length);
  let off = 0;
  for (const c of chunks) {
    joined.set(c.data, off);
    off += c.data.length;
  }
  assert.deepEqual([...joined], [...bytes]);
});

test('pack/unpack chunk preserves index and payload', () => {
  const data = pseudoRandomBytes(500);
  const packed = packChunk(7, data);
  assert.equal(packed.length, 504);
  const { index, data: back } = unpackChunk(packed);
  assert.equal(index, 7);
  assert.deepEqual([...back], [...data]);
  assert.throws(() => unpackChunk(new Uint8Array(3)), /too short/);
});

test('makeMeta computes chunk counts, including the empty-file edge case', () => {
  const meta = makeMeta({ name: 'a.bin', size: CHUNK_SIZE * 2 + 1, type: 'application/octet-stream', hash: 'x' });
  assert.equal(meta.chunks, 3);
  assert.equal(makeMeta({ name: 'empty.txt', size: 0 }).chunks, 0);
  assert.throws(() => makeMeta({ name: '', size: 10 }), /name/);
  assert.throws(() => makeMeta({ name: 'a', size: -1 }), /size/);
});

test('validateMeta rejects path traversal and inconsistent counts', () => {
  const good = makeMeta({ name: 'photo.png', size: 100, hash: 'x' });
  assert.equal(validateMeta(good), good);
  assert.throws(() => validateMeta({ ...good, name: '../evil' }), /path separators/);
  assert.throws(() => validateMeta({ ...good, chunks: 99 }), /Chunk count/);
  assert.throws(() => validateMeta({ ...good, v: 99 }), /version/);
  assert.throws(() => validateMeta(null), /object/);
});

test('FileReceiver reassembles out-of-order chunks and verifies the hash', async () => {
  const bytes = pseudoRandomBytes(100_000);
  const hash = await sha256Hex(bytes);
  const meta = makeMeta({ name: 'demo.bin', size: bytes.length, type: 'application/octet-stream', hash });
  const receiver = new FileReceiver(meta);
  const chunks = splitIntoChunks(bytes);
  // Deliver in reverse order, with one duplicate.
  assert.equal(receiver.progress, 0);
  for (let i = chunks.length - 1; i >= 0; i--) {
    assert.equal(receiver.addChunk(chunks[i].index, chunks[i].data), true);
  }
  assert.equal(receiver.addChunk(0, chunks[0].data), false); // duplicate ignored
  assert.equal(receiver.progress, 1);
  assert.equal(receiver.complete, true);
  assert.deepEqual([...receiver.assemble()], [...bytes]);
  assert.equal(await receiver.verify(), true);
});

test('FileReceiver detects a corrupted byte via the hash', async () => {
  const bytes = pseudoRandomBytes(50_000);
  const hash = await sha256Hex(bytes);
  const meta = makeMeta({ name: 'x.bin', size: bytes.length, hash });
  const receiver = new FileReceiver(meta);
  const chunks = splitIntoChunks(bytes);
  chunks[0].data[0] ^= 0xff; // corrupt one byte
  for (const c of chunks) receiver.addChunk(c.index, c.data);
  assert.equal(await receiver.verify(), false);
});

test('FileReceiver rejects out-of-range chunk indexes and incomplete assembly', () => {
  const meta = makeMeta({ name: 'x.bin', size: 10 });
  const receiver = new FileReceiver(meta);
  assert.throws(() => receiver.addChunk(1, new Uint8Array(1)), /out of range/);
  assert.throws(() => receiver.assemble(), /incomplete/);
});

test('FileReceiver handles an empty file immediately', async () => {
  const meta = makeMeta({ name: 'empty.txt', size: 0, hash: await sha256Hex(new Uint8Array(0)) });
  const receiver = new FileReceiver(meta);
  assert.equal(receiver.complete, true);
  assert.equal(receiver.assemble().length, 0);
  assert.equal(await receiver.verify(), true);
});

test('formatBytes and formatSpeed produce readable values', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(2 * 1024 * 1024), '2.0 MB');
  assert.equal(formatSpeed(1536), '1.5 KB/s');
});

test('withTimeout resolves fast promises and rejects stalled ones', async () => {
  assert.equal(await withTimeout(Promise.resolve(42), 1000, 'slow'), 42);
  await assert.rejects(
    () => withTimeout(new Promise(() => {}), 10, 'timed out'),
    /timed out/,
  );
});
