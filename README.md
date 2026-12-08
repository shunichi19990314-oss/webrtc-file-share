# WebRTC File Share

[![CI](https://github.com/shunichi19990314-oss/webrtc-file-share/actions/workflows/ci.yml/badge.svg)](https://github.com/shunichi19990314-oss/webrtc-file-share/actions/workflows/ci.yml)

**Live demo:** https://shunichi19990314-oss.github.io/webrtc-file-share/

Send files directly from one browser to another over WebRTC. **No server, no upload, no account, no build step.** Open the page, copy-paste two short codes, and the file moves peer-to-peer over an encrypted DataChannel.

## What's new — why this is not just another file sender

Most "P2P file sharing" tools still run a signaling server (and often a relay) in the background. This one has **no server of any kind**:

- **Manual signaling, zero infrastructure.** The offer/answer exchange is a base64url code you copy-paste yourself (chat, email, QR — anything). There is no signaling server to run, pay for, or trust, and no STUN/TURN server either — host candidates are enough for two browsers on the same network.
- **Loopback demo: a real transfer in one tab.** No second device? One click opens two genuine `RTCPeerConnection`s inside the page and pushes a generated 256 KiB file through them, then verifies every byte with SHA-256. It proves the whole pipeline — chunking, flow control, reassembly, hashing — without needing a peer.
- **Integrity by design, not by luck.** Files are split into 16 KiB chunks with a 4-byte index header, reassembled in index order (out-of-order arrival is fine), and SHA-256-verified on receipt. A corrupted byte is detected and reported instead of silently saved.
- **Backpressure done properly.** The sender respects `bufferedAmountLowThreshold` instead of flooding the channel, so multi-megabyte files don't blow up memory.

## Features

- Drag & drop or click to send multiple files
- Per-file progress bars with live throughput
- SHA-256 verification of every received file
- English UI with a 日本語 toggle
- Works offline once loaded (no CDN, no external assets, zero dependencies)

## How to use

1. Open the demo in two browsers (same network).
2. Browser A: **Create offer** → copy the code → send it to browser B.
3. Browser B: paste the code → **Create answer** → copy the answer code back to A.
4. Browser A: paste the answer → **Connect**.
5. Drop files. Received files appear with a download link and a SHA-256 check.

## How it works

```
File ──▶ split into 16 KiB chunks (4-byte index header each)
     ──▶ RTCDataChannel (ordered, reliable) with bufferedAmount flow control
     ──▶ FileReceiver collects by index → reassembles → SHA-256 verify → download
```

Signaling codes are `base64url(JSON(SDP))` — short enough to paste anywhere, with whitespace tolerated on paste.

## Development

```sh
npm test   # node:test, 14 tests — chunking, signaling codec, receiver, hashing
```

Core logic lives in `share.js` (environment-agnostic, no DOM): the signaling codec, chunk pack/unpack, `FileReceiver`, and SHA-256 helpers. `app.js` wires it to `RTCPeerConnection` and the UI.

## Limitations

- No STUN/TURN server, so peers must be directly reachable (same LAN/VPN, or public IPs). This is a deliberate trade-off to keep the app serverless.
- Files are held in memory during transfer; very large files (multi-GB) are not a good fit.
- Requires a browser with WebRTC (all modern browsers).

## License

MIT

---

## 日本語での説明

**WebRTC File Share** — ブラウザ同士でファイルを直接送る、サーバ不要のP2Pファイル転送ツールです。シグナリングサーバも中継サーバも存在せず、オファー／アンサーの交換はコピー＆ペーストで行います。

### 何が新しいのか

- **シグナリングサーバが存在しない**：多くの「P2Pファイル共有」は裏でシグナリングサーバ（時に中継サーバ）を動かしていますが、このツールはコードのコピペだけで接続します。STUN/TURNも使いません。
- **ループバックデモ**：2台目がなくても、ページ内で2つの本物の `RTCPeerConnection` を開いて256 KiBのファイルを実際に送り、SHA-256で全バイトを検証します。転送パイプライン全体が動くことを1タブで証明できます。
- **完全性チェック**：16 KiBチャンク＋4バイトのインデックスヘッダで分割し、到着順がバラバラでもインデックス順に再構成。受信後にSHA-256で検証し、破損があれば検出して報告します。
- **バックプレッシャ**：`bufferedAmountLowThreshold` を使った流量制御で、大きなファイルでもチャネルを溢れさせません。

### 使い方

1. 同じネットワーク上の2つのブラウザでデモを開きます。
2. ブラウザAで「Create offer」を押し、コードをブラウザBへ送ります。
3. ブラウザBでコードを貼り付けて「Create answer」を押し、アンサーのコードをAへ送り返します。
4. ブラウザAでアンサーを貼り付けて「Connect」を押します。
5. ファイルをドロップすると送信され、受信側にはダウンロードリンクが表示されます。

### 制限

- STUN/TURNサーバを使わないため、ピア同士が直接到達可能である必要があります（同じLAN/VPNなど）。サーバレスを保つための意図的なトレードオフです。
- 転送中はファイルをメモリに保持するため、数GB級のファイルには向きません。
