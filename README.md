# DropLink v2.3

Peer-to-peer file and text sharing over WebRTC (PeerJS data channels). Files go
directly between the two devices — no uploads, no server storage.

## What is new in 2.3

**Confirmed delivery.** The old sender reported "Transfer complete!" as soon as
the last chunk left the socket. That was not proof of anything: the receiving
browser still had to assemble the file, and it could fail there. Now the
receiver verifies byte count and chunk count, saves the file, and only then
sends an `ack`. The sender waits for that ack and reports one of three honest
outcomes — delivered and confirmed, delivery failed (with the receiver's
reason), or sent-but-not-confirmed (with a "send again" button).

**Low-memory big-file receiving.** Below 100 MB nothing changes: chunks are
buffered and assembled into a Blob. Above 100 MB, and when the browser supports
the File System Access API (Chrome and Edge, desktop and Android), the receiver
offers "save straight to disk". Chunks are then written to the chosen file as
they arrive, so a multi-GB transfer no longer needs multi-GB of free RAM. The
prompt times out after 10 seconds and falls back to normal receiving, so
ignoring it is always safe.

**Backwards compatible.** Before streaming, the sender waits up to 12 seconds
for a `ready` message. An older DropLink never sends one, so the sender detects
that, proceeds in the legacy mode and skips the confirmation step instead of
hanging. New receivers still accept old senders: chunks that arrive before a
save location is picked are buffered, then flushed to disk in order if the user
picks one.

## Files

- `index.html` — page structure and script loading order
- `style.css` — styling (dark carbon + acid-lime palette)
- `js/core.js` — config, shared state, DOM references, utilities, progress helpers
- `js/connection.js` — PeerJS connection, ICE/network diagnostics, QR rendering
- `js/transfer.js` — file queue, delivery handshake, disk streaming, receiving
- `js/text-share.js` — clipboard/text sharing and the two-message session history
- `js/app.js` — initialization and UI event handlers
- `js/scanner.js` — optional camera QR scanning for the pairing code

These are classic browser scripts sharing global state, not ES modules. The load
order in `index.html` matters: core → connection → transfer → text-share → app →
scanner.

## Wire protocol

Control messages are JSON strings; file data is binary packets framed as a
4-byte big-endian chunk index followed by the payload.

| Direction | Message | Meaning |
| --- | --- | --- |
| sender → receiver | `{t:'meta', id, name, size, mime, chunks, chunkSize}` | a file is starting |
| receiver → sender | `{t:'ready', id, mode:'disk'\|'memory'}` | how it will be received |
| sender → receiver | binary packets | the file itself |
| sender → receiver | `{t:'done', id}` | last chunk handed to the socket |
| receiver → sender | `{t:'ack', id, ok:true, bytes, ms}` | verified and saved |
| receiver → sender | `{t:'ack', id, ok:false, error}` | it failed, with the reason |
| either | `{t:'cancel', id}` | transfer abandoned |
| either | `{t:'text', text}` | shared text |

## Deploying

Upload the whole folder, keeping the `js/` subdirectory, to a static host
(Render static site: build command `true`, publish directory `.`; Netlify and
GitHub Pages work the same). The page needs internet for the PeerJS, QRCode.js
and jsQR CDN scripts, plus signaling and STUN.

Test over HTTPS with two devices. Camera QR scanning and clipboard access both
require a secure context. Run locally with `python -m http.server` from this
directory; note that `localhost` on a phone means the phone itself, not the
laptop.

## Known limits

`TURN_SERVERS` in `js/connection.js` is empty, so networks that need a relay
(symmetric NAT, some mobile-data and strict firewall cases) cannot connect.
Adding your own Metered/Twilio/coturn credentials restores that path. Without a
relay, direct local discovery sometimes needs the optional "Enable direct local
link" button, which asks for a camera or microphone permission only when you
press it, stops the tracks immediately and records nothing.

## Restoration and testing note

Restored from user-provided source files. `style.css`, `js/scanner.js`, and `js/text-share.js` came from the prior scan-history version because updated copies were not provided. Simulation tests passed; physical device testing is still required. Disk-streaming uses an asynchronous write queue without receiver-side flow control, so memory use is not guaranteed to remain bounded if storage is slower than the network. Large-file support is experimental. A memory-mode ACK means the file was assembled and a download offered; it does not establish the user saved it.
