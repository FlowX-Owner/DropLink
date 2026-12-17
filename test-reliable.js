/* Protocol simulation test for DropLink v2.3
   Runs the real js/* files inside two VM contexts (sender + receiver),
   wires their conn.send() to each other, and verifies:
   T1 memory-mode end-to-end with delivery ack
   T2 disk-streaming mode (showSaveFilePicker mock)
   T3 legacy receiver (never answers 'ready') -> sender falls back
   T4 ack timeout -> "not confirmed" UI -> retry succeeds
   T5 receiver failure ack -> "delivery failed" UI
   T6 receiver auto-fallback to memory when user ignores the prompt  */
'use strict';
const fs = require('fs'), vm = require('vm'), path = require('path');
const PROJECT = __dirname;
const FILES = ['core.js', 'connection.js', 'transfer.js', 'text-share.js', 'app.js', 'scanner.js'];

function makeEl(id) {
  const el = {
    id, tagName: 'DIV', value: '', textContent: '', innerHTML: '', href: '', download: '',
    disabled: false, style: {}, children: [], handlers: {}, _parent: null,
    classList: {
      _s: new Set(),
      add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
      contains(c) { return this._s.has(c); },
      toggle(c, f) { if (f === undefined) f = !this._s.has(c); f ? this._s.add(c) : this._s.delete(c); }
    },
    addEventListener(n, f) { (this.handlers[n] = this.handlers[n] || []).push(f); },
    removeEventListener(n, f) { if (this.handlers[n]) this.handlers[n] = this.handlers[n].filter(x => x !== f); },
    setAttribute() {}, getAttribute() { return null; }, focus() {},
    click() { (this.handlers['click'] || []).forEach(f => f({ preventDefault() {}, stopPropagation() {}, target: el })); },
    getContext() {
      return { drawImage() {}, getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(Math.max(4, w * h * 4)), width: w, height: h }) };
    },
    appendChild(c) { c._parent = el; this.children.push(c); return c; },
    removeChild(c) { this.children = this.children.filter(x => x !== c); if (c._parent === el) c._parent = null; },
    play() { return Promise.resolve(); }, pause() {}
  };
  Object.defineProperty(el, 'parentNode', { get() { return el._parent; } });
  return el;
}

function makeCtx() {
  const els = new Map();
  const document = {
    readyState: 'loading', hidden: false,
    getElementById(id) { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); },
    createElement(tag) { const e = makeEl('<' + tag + '>'); e.tagName = String(tag).toUpperCase(); return e; },
    querySelector() { return makeEl('qs'); },
    addEventListener() {}, removeEventListener() {}
  };
  document.body = makeEl('body');
  const sandbox = {
    console, performance, setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, JSON, Math, Date, Uint8Array, ArrayBuffer, DataView, Blob, File: globalThis.File || require('buffer').File,
    TextEncoder, TextDecoder,
    requestAnimationFrame: fn => setTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame: id => clearTimeout(id),
    addEventListener() {}, removeEventListener() {},
    document,
    navigator: { userAgent: 'node-test' },
    location: { protocol: 'https:', search: '', origin: 'https://drop.test', pathname: '/' },
    crypto: require('crypto').webcrypto,
    isSecureContext: true,
    Peer: class { constructor() {} on() {} destroy() {} }
  };
  sandbox.window = sandbox;
  sandbox.URL = { createObjectURL: () => 'blob:mock-' + Math.random(), revokeObjectURL() {}, URLSearchParams };
  vm.createContext(sandbox);
  for (const f of FILES) {
    vm.runInContext(fs.readFileSync(path.join(PROJECT, 'js', f), 'utf8'), sandbox, { filename: f });
  }
  sandbox._els = els;
  return sandbox;
}

const dcMock = () => ({ readyState: 'open', bufferedAmount: 0, bufferedAmountLowThreshold: 0, addEventListener() {}, removeEventListener() {} });

function link(a, b, opts = {}) {
  a.state.conn = { open: true, dataChannel: dcMock(), peerConnection: null, send: d => deliver(d, b, opts.drop) };
  b.state.conn = { open: true, dataChannel: dcMock(), peerConnection: null, send: d => deliver(d, a, opts.dropBack) };
}
function deliver(data, target, drop) {
  setTimeout(() => {
    if (drop && drop(data)) return;
    target.handleIncomingData(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
  }, 0);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 8000, what = 'condition') {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('TIMEOUT waiting for ' + what);
    await sleep(10);
  }
}
function assert(cond, msg) { if (!cond) throw new Error('ASSERT FAILED: ' + msg); }
function mkFile(size, name, type) {
  const buf = new Uint8Array(size);
  for (let i = 0; i < size; i++) buf[i] = (i * 7 + 13) % 256;
  return { file: new File([buf], name, { type }), buf };
}
const isAck = d => typeof d === 'string' && d.includes('"ack"');
const el = (ctx, id) => ctx._els.get(id);

(async function run() {
  /* ---------------- T1: memory mode, delivery confirmed ---------------- */
  {
    const A = makeCtx(), B = makeCtx();
    link(A, B);
    const { file } = mkFile(300 * 1024, 'photo.jpg', 'image/jpeg');
    A.enqueueFiles([file]);
    await until(() => !A.state.sending && A.state.lastSendResult, 8000, 'T1 send');
    const res = A.state.lastSendResult;
    assert(res.ok && res.delivered && res.ack && res.ack.ok, 'T1 delivered with ack: ' + JSON.stringify(res));
    assert(res.ack.bytes === file.size, 'T1 ack bytes match');
    assert(el(B, 'complete-title').textContent === 'File received!', 'T1 receiver title: ' + el(B, 'complete-title').textContent);
    assert(el(A, 'complete-title').textContent === 'Delivered! ✅', 'T1 sender title: ' + el(A, 'complete-title').textContent);
    assert(el(A, 'complete-detail-text').textContent.includes('confirmed receipt'), 'T1 sender detail');
    console.log('T1 PASS — memory mode, ack-confirmed delivery, both UIs correct');
  }

  /* ---------------- T2: disk-streaming mode ---------------- */
  {
    const A = makeCtx(), B = makeCtx();
    link(A, B);
    B.CFG.DISK_PROMPT_BYTES = 1000; // force the prompt for our small test file
    const written = [];
    let closed = false, aborted = false;
    const writable = {
      write(b) { written.push(new Uint8Array(b)); return Promise.resolve(); },
      close() { closed = true; return Promise.resolve(); },
      abort() { aborted = true; return Promise.resolve(); }
    };
    const handle = { createWritable: () => Promise.resolve(writable), getFile: () => Promise.resolve(new File([''], 'big.bin')) };
    B.window.showSaveFilePicker = () => Promise.resolve(handle);
    const { file, buf } = mkFile(5000, 'big.bin', 'application/octet-stream');
    A.enqueueFiles([file]);
    await until(() => B.state.incoming && B.state.incoming.mode === 'pending', 3000, 'T2 prompt');
    assert(!el(B, 'disk-prompt').classList.contains('hidden'), 'T2 disk prompt visible');
    B.chooseDiskSave(); // simulates the user tapping the button
    await until(() => !A.state.sending && A.state.lastSendResult, 8000, 'T2 send');
    const res = A.state.lastSendResult;
    const total = written.reduce((s, u) => s + u.length, 0);
    assert(res.ok && res.delivered && res.ack.ok, 'T2 delivered: ' + JSON.stringify(res));
    assert(closed && !aborted, 'T2 writable closed, not aborted');
    assert(total === buf.length, 'T2 all bytes written to disk: ' + total + '/' + buf.length);
    const first = Buffer.concat(written.map(u => Buffer.from(u)));
    assert(first.equals(Buffer.from(buf)), 'T2 file content byte-identical on disk');
    assert(el(B, 'complete-title').textContent === 'File saved! ✅', 'T2 receiver title: ' + el(B, 'complete-title').textContent);
    console.log('T2 PASS — disk streaming: exact bytes on disk, close+ack, correct UIs');
  }

  /* ---------------- T3: legacy receiver fallback ---------------- */
  {
    const A = makeCtx();
    A.CFG.READY_TIMEOUT = 120;
    const got = [];
    A.state.conn = { open: true, dataChannel: dcMock(), peerConnection: null, send: d => got.push(d) };
    const { file } = mkFile(1000, 'x.txt', 'text/plain');
    const res = await A.sendFile(file);
    assert(res.ok && res.delivered && res.legacy === true, 'T3 legacy fallback: ' + JSON.stringify(res));
    assert(typeof got[0] === 'string' && got[0].includes('"meta"'), 'T3 meta first');
    assert(got.filter(x => typeof x !== 'string').length === Math.ceil(1000 / (64 * 1024)) || got.length > 2, 'T3 chunks streamed');
    assert(got.some(x => typeof x === 'string' && x.includes('"done"')), 'T3 done sent');
    console.log('T3 PASS — old receiver (no ready/ack): sender proceeds and completes');
  }

  /* ---------------- T4: ack timeout -> retry ---------------- */
  {
    const A = makeCtx(), B = makeCtx();
    let dropAcks = true;
    link(A, B, { dropBack: d => dropAcks && isAck(d) });
    A.CFG.ACK_TIMEOUT = 150;
    const { file } = mkFile(2000, 'doc.pdf', 'application/pdf');
    A.enqueueFiles([file]);
    await until(() => !A.state.sending && A.state.lastSendResult, 8000, 'T4 timeout');
    let res = A.state.lastSendResult;
    assert(res.ok && !res.delivered && res.ack && res.ack.timeout, 'T4 timeout result: ' + JSON.stringify(res));
    assert(el(A, 'complete-title').textContent === 'Sent — not confirmed ⚠️', 'T4 title: ' + el(A, 'complete-title').textContent);
    assert(!el(A, 'btn-retry-send').classList.contains('hidden'), 'T4 retry button visible');
    // now let acks through and hit retry
    dropAcks = false;
    A.state.lastSendResult = null;
    A.retrySend();
    await until(() => !A.state.sending && A.state.lastSendResult, 8000, 'T4 retry');
    res = A.state.lastSendResult;
    assert(res.ok && res.delivered && res.ack.ok, 'T4 retry delivered: ' + JSON.stringify(res));
    assert(el(A, 'btn-retry-send').classList.contains('hidden'), 'T4 retry hidden after success');
    assert(el(A, 'complete-title').textContent === 'Delivered! ✅', 'T4 title after retry');
    console.log('T4 PASS — no ack => "not confirmed" + retry; retry delivers and confirms');
  }

  /* ---------------- T5: receiver reports failure ---------------- */
  {
    const A = makeCtx(), B = makeCtx();
    link(A, B);
    B.finalizeMemoryIncoming = function (t) { B.sendAckFail(t, 'no space left on device'); };
    const { file } = mkFile(1500, 'vid.mp4', 'video/mp4');
    A.enqueueFiles([file]);
    await until(() => !A.state.sending && A.state.lastSendResult, 8000, 'T5 fail ack');
    const res = A.state.lastSendResult;
    assert(res.ok && !res.delivered && res.ack.error === 'no space left on device', 'T5 fail result: ' + JSON.stringify(res));
    assert(el(A, 'complete-title').textContent === 'Delivery failed ⚠️', 'T5 title');
    assert(el(A, 'complete-detail-text').textContent.includes('no space left'), 'T5 detail shows receiver error');
    assert(!el(A, 'btn-retry-send').classList.contains('hidden'), 'T5 retry visible');
    console.log('T5 PASS — receiver failure surfaces its exact reason on the sender');
  }

  /* ---------------- T6: prompt ignored -> auto memory fallback ---------------- */
  {
    const A = makeCtx(), B = makeCtx();
    link(A, B);
    B.CFG.DISK_PROMPT_BYTES = 1000;
    B.CFG.RECEIVER_DECIDE_MS = 200;
    B.window.showSaveFilePicker = () => Promise.reject(new Error('should not be called'));
    const { file } = mkFile(3000, 'notes.txt', 'text/plain');
    A.enqueueFiles([file]);
    await until(() => !A.state.sending && A.state.lastSendResult, 8000, 'T6 auto fallback');
    const res = A.state.lastSendResult;
    assert(res.ok && res.delivered && res.ack.ok, 'T6 delivered via memory: ' + JSON.stringify(res));
    assert(el(B, 'disk-prompt').classList.contains('hidden'), 'T6 prompt auto-hidden');
    assert(el(B, 'complete-title').textContent === 'File received!', 'T6 receiver memory path');
    console.log('T6 PASS — ignoring the disk prompt safely falls back to normal receive');
  }

  console.log('\nALL 6 PROTOCOL TESTS PASSED ✅');
})().catch(e => { console.error('\n❌ ' + e.message); process.exit(1); });
