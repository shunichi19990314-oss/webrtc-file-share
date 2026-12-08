// webrtc-file-share — core logic (environment-agnostic, no DOM, no browser APIs).
// Pure functions + the receiver state machine, unit-tested with node:test.
// The browser app (app.js) wires this to RTCPeerConnection / RTCDataChannel.

export const CHUNK_SIZE = 16 * 1024; // 16 KiB per DataChannel message
export const PROTOCOL_VERSION = 1;

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Encode bytes to unpadded base64url (works in Node and browsers). */
export function base64UrlEncode(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64URL[b0 >> 2];
    out += B64URL[((b0 & 0x03) << 4) | (b1 >> 4)];
    if (i + 1 < bytes.length) out += B64URL[((b1 & 0x0f) << 2) | (b2 >> 6)];
    if (i + 2 < bytes.length) out += B64URL[b2 & 0x3f];
  }
  return out;
}

/** Decode unpadded base64url back to bytes. Throws on invalid input. */
export function base64UrlDecode(str) {
  const clean = String(str).trim().replace(/\s+/g, '');
  if (!/^[A-Za-z0-9_-]*$/.test(clean)) throw new Error('Invalid base64url characters');
  const bytes = [];
  let acc = 0;
  let bits = 0;
  for (const ch of clean) {
    const v = B64URL.indexOf(ch);
    if (v < 0) throw new Error('Invalid base64url character');
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

/** Encode a signaling object (offer / answer) to a short copy-paste code. */
export function encodeSignal(obj) {
  const json = JSON.stringify(obj);
  return base64UrlEncode(new TextEncoder().encode(json));
}

/** Decode a copy-paste signaling code back to an object. Throws on bad input. */
export function decodeSignal(code) {
  const bytes = base64UrlDecode(code);
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** SHA-256 hex digest (WebCrypto; available in browsers and Node >= 19). */
export async function sha256Hex(bytes) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Build the metadata object sent before the first chunk of a file. */
export function makeMeta({ name, size, type, hash, chunkSize = CHUNK_SIZE }) {
  if (typeof name !== 'string' || name.length === 0) throw new Error('File name is required');
  if (!Number.isInteger(size) || size < 0) throw new Error('File size must be a non-negative integer');
  return {
    v: PROTOCOL_VERSION,
    kind: 'file-meta',
    name,
    size,
    type: type || 'application/octet-stream',
    hash: hash || null,
    chunkSize,
    chunks: size === 0 ? 0 : Math.ceil(size / chunkSize),
  };
}

/** Validate metadata received from a peer. Throws on anything malformed. */
export function validateMeta(meta) {
  if (!meta || typeof meta !== 'object') throw new Error('Meta must be an object');
  if (meta.v !== PROTOCOL_VERSION) throw new Error('Unsupported protocol version');
  if (meta.kind !== 'file-meta') throw new Error('Not a file-meta message');
  if (typeof meta.name !== 'string' || meta.name.length === 0 || meta.name.length > 255) {
    throw new Error('Invalid file name');
  }
  if (meta.name.includes('/') || meta.name.includes('\\')) throw new Error('File name must not contain path separators');
  if (!Number.isInteger(meta.size) || meta.size < 0 || meta.size > 2 * 1024 * 1024 * 1024) {
    throw new Error('Invalid file size');
  }
  if (!Number.isInteger(meta.chunks) || meta.chunks < 0) throw new Error('Invalid chunk count');
  if (!Number.isInteger(meta.chunkSize) || meta.chunkSize <= 0 || meta.chunkSize > 1024 * 1024) {
    throw new Error('Invalid chunk size');
  }
  const expected = meta.size === 0 ? 0 : Math.ceil(meta.size / meta.chunkSize);
  if (meta.chunks !== expected) throw new Error('Chunk count does not match size');
  return meta;
}

/** Split bytes into indexed chunks. */
export function splitIntoChunks(bytes, chunkSize = CHUNK_SIZE) {
  const out = [];
  for (let i = 0, idx = 0; i < bytes.length; i += chunkSize, idx++) {
    out.push({ index: idx, data: bytes.slice(i, i + chunkSize) });
  }
  return out;
}

/**
 * Wire format for one chunk: 4-byte big-endian chunk index + raw bytes.
 * A fixed header keeps the receiver order-independent (chunks may arrive
 * out of order; the receiver reassembles by index).
 */
export function packChunk(index, data) {
  const out = new Uint8Array(4 + data.length);
  new DataView(out.buffer).setUint32(0, index, false);
  out.set(data, 4);
  return out;
}

export function unpackChunk(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.length < 4) throw new Error('Chunk message too short');
  const index = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, false);
  return { index, data: bytes.slice(4) };
}

/** Receiver side of a transfer: collects chunks by index, reassembles in order. */
export class FileReceiver {
  constructor(meta) {
    this.meta = validateMeta(meta);
    this.chunks = new Array(this.meta.chunks).fill(null);
    this.received = 0;
  }

  /** Store one chunk. Returns true if it was new, false if a duplicate. */
  addChunk(index, data) {
    if (!Number.isInteger(index) || index < 0 || index >= this.meta.chunks) {
      throw new Error(`Chunk index ${index} out of range`);
    }
    if (this.chunks[index]) return false;
    if (data.length > this.meta.chunkSize) throw new Error('Chunk larger than declared size');
    this.chunks[index] = data;
    this.received += 1;
    return true;
  }

  get progress() {
    return this.meta.chunks === 0 ? 1 : this.received / this.meta.chunks;
  }

  get complete() {
    return this.received === this.meta.chunks;
  }

  /** Concatenate chunks in index order. Throws until complete. */
  assemble() {
    if (!this.complete) throw new Error('Transfer incomplete');
    const out = new Uint8Array(this.meta.size);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }

  /** Verify the assembled bytes against the hash in the metadata. */
  async verify() {
    if (!this.meta.hash) return null;
    const bytes = this.assemble();
    return (await sha256Hex(bytes)) === this.meta.hash;
  }
}

/** Human-readable byte size, e.g. 1536 -> "1.5 KB". */
export function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** Human-readable throughput, e.g. 1_500_000 bytes/s -> "1.4 MB/s". */
export function formatSpeed(bytesPerSecond) {
  return `${formatBytes(bytesPerSecond)}/s`;
}

/**
 * Race a promise against a timeout. The timeout rejects with `message` so a
 * stalled WebRTC step (e.g. a DataChannel that never opens because ICE is
 * blocked in this environment) fails loudly instead of hanging forever.
 */
export function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
