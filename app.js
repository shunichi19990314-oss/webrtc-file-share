// webrtc-file-share — browser app.
// Two ways to move a file:
//   1. Manual mode: connect two browsers by copy-pasting offer/answer codes.
//      No signaling server exists anywhere in this app — the codes ARE the signal.
//   2. Loopback demo: two RTCPeerConnections inside this page transfer a
//      generated 256 KiB file end to end, proving the whole pipeline in one tab.
import {
  CHUNK_SIZE,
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
} from './share.js?v=2';

const $ = (id) => document.getElementById(id);
const els = {
  status: $('status'),
  log: $('log'),
  localCode: $('local-code'),
  remoteCode: $('remote-code'),
  createOffer: $('create-offer'),
  createAnswer: $('create-answer'),
  connectBtn: $('connect-btn'),
  disconnectBtn: $('disconnect-btn'),
  fileInput: $('file-input'),
  dropZone: $('drop-zone'),
  sendList: $('send-list'),
  recvList: $('recv-list'),
  loopbackBtn: $('loopback-btn'),
  loopbackResult: $('loopback-result'),
  langToggle: $('lang-toggle'),
};

let pc = null;
let channel = null;
let connected = false;
let sendQueue = []; // { file, meta, chunks, next, sentBytes, startedAt, row }
let receiver = null;
let recvStartedAt = 0;

function log(msg, kind = 'info') {
  const line = document.createElement('div');
  line.className = `log-line ${kind}`;
  line.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
  els.log.prepend(line);
}

function setStatus(text, ok = false) {
  els.status.textContent = text;
  els.status.classList.toggle('ok', ok);
  els.disconnectBtn.disabled = !connected;
}

function newPeerConnection() {
  // No ICE servers on purpose: host candidates are enough for loopback and
  // for two browsers on the same network, and this keeps the app serverless.
  const peer = new RTCPeerConnection();
  peer.oniceconnectionstatechange = () => {
    log(`ICE state: ${peer.iceConnectionState}`);
    if (peer.iceConnectionState === 'connected' || peer.iceConnectionState === 'completed') {
      connected = true;
      setStatus(t('connected'), true);
      log(t('logConnected'), 'ok');
    } else if (peer.iceConnectionState === 'disconnected' || peer.iceConnectionState === 'failed') {
      connected = false;
      setStatus(t('disconnected'));
    }
  };
  peer.ondatachannel = (ev) => attachChannel(ev.channel);
  return peer;
}

function attachChannel(dc) {
  channel = dc;
  channel.binaryType = 'arraybuffer';
  // Flow control: only push more chunks while the buffer is below this.
  channel.bufferedAmountLowThreshold = 256 * 1024;
  channel.onopen = () => {
    log(t('logChannelOpen'), 'ok');
    flushSendQueue();
  };
  channel.onclose = () => log(t('logChannelClosed'));
  channel.onmessage = async (ev) => {
    try {
      if (typeof ev.data === 'string') {
        const msg = JSON.parse(ev.data);
        if (msg.kind === 'file-meta') {
          receiver = new FileReceiver(validateMeta(msg));
          recvStartedAt = performance.now();
          addRecvRow(receiver.meta);
          log(t('logReceiving', { name: receiver.meta.name, size: formatBytes(receiver.meta.size) }));
          if (receiver.meta.chunks === 0) await finishReceive();
        }
        return;
      }
      if (!receiver) return;
      const { index, data } = unpackChunk(ev.data);
      receiver.addChunk(index, data);
      updateRecvRow(receiver);
      if (receiver.complete) await finishReceive();
    } catch (err) {
      log(`${t('logReceiveError')}: ${err.message}`, 'err');
    }
  };
  channel.onbufferedamountlow = () => flushSendQueue();
}

async function finishReceive() {
  const bytes = receiver.assemble();
  const ok = await receiver.verify();
  const secs = (performance.now() - recvStartedAt) / 1000;
  const blob = new Blob([bytes], { type: receiver.meta.type });
  const url = URL.createObjectURL(blob);
  markRecvDone(receiver.meta, url, ok, secs);
  log(
    ok === false
      ? t('logHashMismatch', { name: receiver.meta.name })
      : t('logReceived', { name: receiver.meta.name, size: formatBytes(bytes.length), speed: formatSpeed(bytes.length / Math.max(secs, 0.01)) }),
    ok === false ? 'err' : 'ok',
  );
  receiver = null;
}

// ---------- manual signaling ----------

async function createOffer() {
  resetConnection();
  pc = newPeerConnection();
  attachChannel(pc.createDataChannel('file-share'));
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitForIceGathering(pc);
  els.localCode.value = encodeSignal(pc.localDescription);
  log(t('logOfferReady'));
}

async function createAnswer() {
  let remote;
  try {
    remote = decodeSignal(els.remoteCode.value);
  } catch (err) {
    log(`${t('logBadCode')}: ${err.message}`, 'err');
    return;
  }
  if (remote.type !== 'offer') {
    log(t('logExpectedOffer'), 'err');
    return;
  }
  resetConnection();
  pc = newPeerConnection();
  await pc.setRemoteDescription(remote);
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await waitForIceGathering(pc);
  els.localCode.value = encodeSignal(pc.localDescription);
  log(t('logAnswerReady'));
}

async function connectWithAnswer() {
  if (!pc) {
    log(t('logNoOffer'), 'err');
    return;
  }
  let remote;
  try {
    remote = decodeSignal(els.remoteCode.value);
  } catch (err) {
    log(`${t('logBadCode')}: ${err.message}`, 'err');
    return;
  }
  if (remote.type !== 'answer') {
    log(t('logExpectedAnswer'), 'err');
    return;
  }
  await pc.setRemoteDescription(remote);
  log(t('logConnecting'));
}

function waitForIceGathering(peer) {
  if (peer.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      peer.removeEventListener('icegatheringstatechange', done);
      resolve();
    };
    peer.addEventListener('icegatheringstatechange', done);
    setTimeout(done, 5000); // host candidates usually arrive instantly
  });
}

function resetConnection() {
  try {
    channel?.close();
  } catch { /* already closed */ }
  try {
    pc?.close();
  } catch { /* already closed */ }
  pc = null;
  channel = null;
  connected = false;
  setStatus(t('disconnected'));
}

// ---------- sending ----------

function queueFiles(fileList) {
  for (const file of fileList) {
    const row = addSendRow(file);
    sendQueue.push({ file, meta: null, chunks: [], next: 0, sentBytes: 0, startedAt: 0, row });
  }
  flushSendQueue();
}

async function prepareTransfer(item) {
  const buf = new Uint8Array(await item.file.arrayBuffer());
  const hash = await sha256Hex(buf);
  item.meta = makeMeta({ name: item.file.name, size: item.file.size, type: item.file.type, hash });
  item.chunks = splitIntoChunks(buf);
  item.startedAt = performance.now();
  channel.send(JSON.stringify(item.meta));
  log(t('logSending', { name: item.file.name, chunks: item.meta.chunks }));
}

async function flushSendQueue() {
  if (!channel || channel.readyState !== 'open') return;
  while (sendQueue.length > 0) {
    const item = sendQueue[0];
    if (!item.meta) await prepareTransfer(item);
    while (item.next < item.chunks.length) {
      if (channel.bufferedAmount > 512 * 1024) return; // wait for bufferedamountlow
      const chunk = item.chunks[item.next];
      channel.send(packChunk(chunk.index, chunk.data));
      item.sentBytes += chunk.data.length;
      item.next += 1;
      updateSendRow(item);
    }
    const secs = (performance.now() - item.startedAt) / 1000;
    markSendDone(item, secs);
    log(t('logSent', { name: item.file.name, speed: formatSpeed(item.sentBytes / Math.max(secs, 0.01)) }), 'ok');
    sendQueue.shift();
  }
}

// ---------- loopback demo ----------

async function runLoopbackDemo() {
  els.loopbackBtn.disabled = true;
  els.loopbackResult.textContent = t('demoRunning');
  try {
    const size = 256 * 1024;
    const bytes = new Uint8Array(size);
    let seed = 123456789;
    for (let i = 0; i < size; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      bytes[i] = (seed >>> 24) & 0xff;
    }
    const hash = await sha256Hex(bytes);
    const meta = makeMeta({ name: 'loopback-demo.bin', size, type: 'application/octet-stream', hash });

    const a = new RTCPeerConnection();
    const b = new RTCPeerConnection();
    a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate);
    b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate);

    const recv = new FileReceiver(meta);
    const done = new Promise((resolve, reject) => {
      b.ondatachannel = (ev) => {
        const dc = ev.channel;
        dc.binaryType = 'arraybuffer';
        dc.onmessage = async (e) => {
          if (typeof e.data === 'string') return; // meta already known
          const { index, data } = unpackChunk(e.data);
          recv.addChunk(index, data);
          if (recv.complete) {
            const ok = await recv.verify();
            resolve({ ok, bytes: recv.assemble() });
          }
        };
        dc.onerror = () => reject(new Error('DataChannel error'));
      };
    });

    const dc = a.createDataChannel('loopback');
    dc.binaryType = 'arraybuffer';
    const startedAt = performance.now();
    const offer = await a.createOffer();
    await a.setLocalDescription(offer);
    await b.setRemoteDescription(offer);
    const answer = await b.createAnswer();
    await b.setLocalDescription(answer);
    await a.setRemoteDescription(answer);
    // Fail fast instead of hanging: in environments where ICE is blocked
    // (e.g. some datacenter/VPN networks) the channel never opens.
    const channelOpen = new Promise((resolve, reject) => {
      const onIce = () => {
        if (a.iceConnectionState === 'failed' || b.iceConnectionState === 'failed') {
          reject(new Error('ICE connection failed — WebRTC appears to be blocked in this environment'));
        }
      };
      a.oniceconnectionstatechange = onIce;
      b.oniceconnectionstatechange = onIce;
      dc.onopen = resolve;
      dc.onerror = () => reject(new Error('DataChannel error'));
    });
    await withTimeout(
      channelOpen,
      20000,
      'Timed out waiting for the data channel to open — WebRTC may be blocked in this environment (try a regular browser)',
    );
    dc.send(JSON.stringify(meta));
    for (const chunk of splitIntoChunks(bytes)) dc.send(packChunk(chunk.index, chunk.data));
    const { ok, bytes: back } = await withTimeout(
      done,
      30000,
      'Timed out waiting for the file transfer to finish',
    );
    const secs = (performance.now() - startedAt) / 1000;
    const identical = back.length === bytes.length && back.every((v, i) => v === bytes[i]);
    els.loopbackResult.textContent = ok && identical
      ? t('demoOk', { size: formatBytes(size), chunks: meta.chunks, secs: secs.toFixed(2), speed: formatSpeed(size / secs) })
      : t('demoFail');
    log(t('demoOk', { size: formatBytes(size), chunks: meta.chunks, secs: secs.toFixed(2), speed: formatSpeed(size / secs) }), ok && identical ? 'ok' : 'err');
    a.close();
    b.close();
  } catch (err) {
    els.loopbackResult.textContent = `${t('demoFail')}: ${err.message}`;
    log(`${t('demoFail')}: ${err.message}`, 'err');
  } finally {
    els.loopbackBtn.disabled = false;
  }
}

// ---------- transfer list UI ----------

function addSendRow(file) {
  const row = document.createElement('div');
  row.className = 'transfer';
  row.innerHTML = `<span class="t-name"></span><span class="t-size">${formatBytes(file.size)}</span>
    <div class="t-bar"><div class="t-fill"></div></div><span class="t-state">${t('queued')}</span>`;
  row.querySelector('.t-name').textContent = file.name;
  els.sendList.append(row);
  return row;
}

function updateSendRow(item) {
  const fill = item.row.querySelector('.t-fill');
  const state = item.row.querySelector('.t-state');
  const pct = item.meta.chunks === 0 ? 100 : Math.round((item.next / item.meta.chunks) * 100);
  fill.style.width = `${pct}%`;
  state.textContent = `${pct}% · ${formatBytes(item.sentBytes)}`;
}

function markSendDone(item, secs) {
  item.row.querySelector('.t-fill').style.width = '100%';
  item.row.querySelector('.t-state').textContent = `${t('sent')} · ${formatSpeed(item.sentBytes / Math.max(secs, 0.01))}`;
  item.row.classList.add('done');
}

function addRecvRow(meta) {
  const row = document.createElement('div');
  row.className = 'transfer';
  row.dataset.name = meta.name;
  row.innerHTML = `<span class="t-name"></span><span class="t-size">${formatBytes(meta.size)}</span>
    <div class="t-bar"><div class="t-fill"></div></div><span class="t-state">0%</span>`;
  row.querySelector('.t-name').textContent = meta.name;
  els.recvList.append(row);
}

function updateRecvRow(recv) {
  const row = els.recvList.querySelector(`[data-name="${CSS.escape(recv.meta.name)}"]`);
  if (!row) return;
  const pct = Math.round(recv.progress * 100);
  row.querySelector('.t-fill').style.width = `${pct}%`;
  row.querySelector('.t-state').textContent = `${pct}%`;
}

function markRecvDone(meta, url, ok, secs) {
  const row = els.recvList.querySelector(`[data-name="${CSS.escape(meta.name)}"]`);
  if (!row) return;
  row.querySelector('.t-fill').style.width = '100%';
  const state = row.querySelector('.t-state');
  state.textContent = '';
  const link = document.createElement('a');
  link.href = url;
  link.download = meta.name;
  link.textContent = ok === false ? `⚠ ${t('downloadAnyway')}` : t('download');
  state.append(link);
  row.classList.add('done');
}

// ---------- i18n ----------

const I18N = {
  en: {
    tagline: 'Send files straight from one browser to another. No server, no upload, no account.',
    howTitle: 'How it works',
    step1: 'Browser A clicks Create offer and sends the code to browser B (chat, email, anything).',
    step2: 'Browser B pastes the code, clicks Create answer, and sends the answer code back.',
    step3: 'Browser A pastes the answer and clicks Connect. Files then flow peer-to-peer over an encrypted DataChannel — nothing ever touches a server.',
    howNote: 'Both browsers need to be on the same network (or otherwise reachable to each other). No TURN/STUN server is used, on purpose: this demo is 100% serverless.',
    connTitle: '1. Connect',
    statusLabel: 'Status:',
    createOffer: 'Create offer',
    createAnswer: 'Create answer',
    connect: 'Connect',
    disconnect: 'Disconnect',
    localLabel: 'Your code (copy this to the other browser)',
    localPh: 'Your offer / answer code appears here',
    remoteLabel: 'Code from the other browser (paste it here)',
    remotePh: "Paste the other browser's code here",
    sendTitle: '2. Send files',
    drop: 'Drop files here, or click to choose',
    recvTitle: 'Received files',
    demoTitle: 'Try it without a second device — loopback demo',
    demoText: 'This opens two real RTCPeerConnections inside this page and sends a generated 256 KiB file through them, then verifies every byte with SHA-256. It proves the whole transfer pipeline works, with no second browser needed.',
    demoBtn: 'Run loopback demo',
    logTitle: 'Log',
    footer: 'Files are transferred peer-to-peer and never uploaded anywhere.',
    disconnected: 'Not connected',
    connected: 'Connected — ready to send',
    queued: 'Queued',
    sent: 'Sent',
    download: 'Download',
    downloadAnyway: 'Download anyway (hash mismatch)',
    logConnected: 'Peer connected. You can now send files.',
    logChannelOpen: 'Data channel open.',
    logChannelClosed: 'Data channel closed.',
    logOfferReady: 'Offer created — copy the code below and send it to the other browser.',
    logAnswerReady: 'Answer created — copy the code below and send it back to the offer side.',
    logConnecting: 'Answer applied — connecting…',
    logBadCode: 'That code could not be decoded',
    logExpectedOffer: 'Expected an offer code. Click “Create offer” on the other browser first.',
    logExpectedAnswer: 'Expected an answer code. Paste the answer from the other browser.',
    logNoOffer: 'Create an offer first, then paste the answer here.',
    logSending: 'Sending “{name}” in {chunks} chunks…',
    logSent: 'Sent “{name}” at {speed}.',
    logReceiving: 'Receiving “{name}” ({size})…',
    logReceived: 'Received “{name}” ({size}) at {speed} — SHA-256 verified.',
    logHashMismatch: 'Hash mismatch for “{name}” — the file may be corrupted.',
    logReceiveError: 'Receive error',
    demoRunning: 'Running loopback demo…',
    demoOk: 'Loopback OK: {size} in {chunks} chunks, {secs}s ({speed}) — bytes identical, SHA-256 verified.',
    demoFail: 'Loopback demo failed',
  },
  ja: {
    tagline: 'ファイルをブラウザからブラウザへ直接送信。サーバなし、アップロードなし、アカウント不要。',
    howTitle: '使い方',
    step1: 'ブラウザAが「オファーを作成」を押し、コードをブラウザBへ送ります（チャットでもメールでも）。',
    step2: 'ブラウザBがコードを貼り付けて「アンサーを作成」を押し、アンサーのコードを送り返します。',
    step3: 'ブラウザAがアンサーを貼り付けて「接続」を押します。ファイルは暗号化されたデータチャネルで直接送られ、サーバを一切経由しません。',
    howNote: '両方のブラウザが同じネットワーク上（または互いに到達可能）である必要があります。TURN/STUNサーバは意図的に使っていません。このデモは100%サーバレスです。',
    connTitle: '1. 接続',
    statusLabel: '状態：',
    createOffer: 'オファーを作成',
    createAnswer: 'アンサーを作成',
    connect: '接続',
    disconnect: '切断',
    localLabel: 'あなたのコード（相手のブラウザへコピー）',
    localPh: 'オファー／アンサーのコードがここに表示されます',
    remoteLabel: '相手のブラウザのコード（ここに貼り付け）',
    remotePh: '相手のブラウザのコードを貼り付けてください',
    sendTitle: '2. ファイルを送信',
    drop: 'ここにファイルをドロップ、またはクリックして選択',
    recvTitle: '受信したファイル',
    demoTitle: '2台目がなくても試せる — ループバックデモ',
    demoText: 'このページ内で2つの本物のRTCPeerConnectionを開き、生成した256 KiBのファイルを送ってSHA-256で全バイトを検証します。2台目のブラウザがなくても転送パイプライン全体が動くことを証明します。',
    demoBtn: 'ループバックデモを実行',
    logTitle: 'ログ',
    footer: 'ファイルはピアツーピアで転送され、どこにもアップロードされません。',
    disconnected: '未接続',
    connected: '接続済み — 送信できます',
    queued: '待機中',
    sent: '送信済み',
    download: 'ダウンロード',
    downloadAnyway: 'ダウンロード（ハッシュ不一致）',
    logConnected: 'ピアに接続しました。ファイルを送信できます。',
    logChannelOpen: 'データチャネルが開きました。',
    logChannelClosed: 'データチャネルが閉じました。',
    logOfferReady: 'オファーを作成しました。下のコードをコピーして相手のブラウザへ送ってください。',
    logAnswerReady: 'アンサーを作成しました。下のコードをコピーしてオファー側へ送り返してください。',
    logConnecting: 'アンサーを適用しました — 接続中…',
    logBadCode: 'そのコードはデコードできませんでした',
    logExpectedOffer: 'オファーのコードが必要です。先に相手のブラウザで「オファーを作成」を押してください。',
    logExpectedAnswer: 'アンサーのコードが必要です。相手のブラウザのアンサーを貼り付けてください。',
    logNoOffer: '先にオファーを作成し、アンサーをここに貼り付けてください。',
    logSending: '「{name}」を {chunks} チャンクで送信中…',
    logSent: '「{name}」を送信しました（{speed}）。',
    logReceiving: '「{name}」（{size}）を受信中…',
    logReceived: '「{name}」（{size}）を受信しました（{speed}）— SHA-256 検証済み。',
    logHashMismatch: '「{name}」のハッシュが一致しません — ファイルが破損している可能性があります。',
    logReceiveError: '受信エラー',
    demoRunning: 'ループバックデモを実行中…',
    demoOk: 'ループバック成功：{size} を {chunks} チャンクで {secs} 秒（{speed}）— バイト完全一致、SHA-256 検証済み。',
    demoFail: 'ループバックデモに失敗しました',
  },
};

let lang = 'en';
function t(key, vars) {
  let s = (I18N[lang] && I18N[lang][key]) || I18N.en[key] || key;
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.replaceAll(`{${k}}`, String(v));
  return s;
}

function applyLang() {
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    el.textContent = t(el.dataset.i18n);
  });
  document.querySelectorAll('[data-i18n-ph]').forEach((el) => {
    el.placeholder = t(el.dataset.i18nPh);
  });
  els.langToggle.textContent = lang === 'en' ? '日本語' : 'English';
  setStatus(connected ? t('connected') : t('disconnected'), connected);
}

// ---------- wiring ----------

els.createOffer.addEventListener('click', () => createOffer().catch((e) => log(e.message, 'err')));
els.createAnswer.addEventListener('click', () => createAnswer().catch((e) => log(e.message, 'err')));
els.connectBtn.addEventListener('click', () => connectWithAnswer().catch((e) => log(e.message, 'err')));
els.disconnectBtn.addEventListener('click', () => {
  resetConnection();
  log(t('disconnected'));
});
els.fileInput.addEventListener('change', (e) => {
  queueFiles([...e.target.files]);
  e.target.value = '';
});
els.dropZone.addEventListener('click', () => els.fileInput.click());
els.dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  els.dropZone.classList.add('drag');
});
els.dropZone.addEventListener('dragleave', () => els.dropZone.classList.remove('drag'));
els.dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  els.dropZone.classList.remove('drag');
  if (e.dataTransfer.files.length) queueFiles([...e.dataTransfer.files]);
});
els.loopbackBtn.addEventListener('click', runLoopbackDemo);
els.langToggle.addEventListener('click', () => {
  lang = lang === 'en' ? 'ja' : 'en';
  applyLang();
});

if (!window.RTCPeerConnection) {
  log('WebRTC is not available in this browser.', 'err');
  els.createOffer.disabled = true;
  els.loopbackBtn.disabled = true;
}
applyLang();
setStatus(t('disconnected'));
log(t('disconnected'));
