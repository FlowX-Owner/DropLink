    /* ==========================================================================
       DropLink — v2
       WebRTC P2P file transfer over PeerJS data channels.

       Transfer protocol (v2.3 — confirmed delivery + low-memory receiving)
       -----------------
       Control messages  : JSON strings
         sender   -> { t:'meta', name, size, mime, chunks, chunkSize, id }
         receiver -> { t:'ready', id, mode:'disk'|'memory' }
                       sent right after meta; the sender waits for it (up to
                       READY_TIMEOUT) before streaming, so the receiver can
                       first pick a save location for big files. An old peer
                       never answers — the sender then proceeds in memory mode
                       and skips the delivery confirmation (legacy path).
         sender   -> { t:'done', id }
         receiver -> { t:'ack', id, ok:true, bytes, ms }   file verified & saved
                    or { t:'ack', id, ok:false, error }    receiver failed
                       the sender only reports "delivered" after this ack.
         either   -> { t:'cancel', id }
       File data         : binary packets, 4-byte big-endian chunk index + payload
                           (the index is a sanity check; the channel is ordered
                           and reliable, so chunks arrive in order)

       Big-file receiving
       ------------------
       * below DISK_PROMPT_BYTES the receiver buffers chunks in memory and
         assembles a Blob, exactly like before (works in every browser)
       * above it — and when the File System Access API exists (Chrome /
         Edge, desktop + Android) — the receiver offers "save straight to
         disk": chunks are written to the chosen file as they arrive, so a
         multi-GB transfer no longer needs multi-GB of free RAM
       * if anything about disk mode fails, the receiver falls back to the
         memory path automatically

       Throughput design
       -----------------
       * chunk size is negotiated from the SCTP transport max message size
       * a prefetch pipeline keeps N chunk reads in flight, so disk reads
         never stall the socket
       * backpressure uses bufferedAmount + the bufferedamountlow event, with a
         cheap poll fallback so a missed event can never cost 400 ms
       * UI is throttled to ~10 fps and mutated in a single rAF batch
       ========================================================================== */
    'use strict';

    var DROPLINK_VERSION = '2.3.0';
    console.log('DropLink v' + DROPLINK_VERSION + ' loaded');

    var CFG = {
        CHUNK_MIN: 16 * 1024,
        CHUNK_MAX: 256 * 1024,
        CHUNK_FALLBACK: 64 * 1024,
        HEADER: 4,
        PREFETCH: 8,                  // chunk reads kept in flight
        HIGH_WATER: 8 * 1024 * 1024,  // pause sending above this buffered amount
        LOW_WATER: 1 * 1024 * 1024,   // bufferedamountlow threshold
        UI_INTERVAL: 100,             // ms between UI repaints
        CONNECT_TIMEOUT: 25000,       // ms per attempt before we start a fresh negotiation
        STALL_CHECK: 10000,           // ms before we check whether the peer sent us anything at all
        MAX_AUTO_RETRIES: 2,          // silent fresh attempts before showing diagnostics
        ACK_TIMEOUT: 20000,           // ms to wait for the peer's save confirmation
        READY_TIMEOUT: 12000,         // sender: ms to wait for the receiver's 'ready'
        RECEIVER_DECIDE_MS: 10000,    // receiver: auto-pick memory mode after this
        DISK_PROMPT_BYTES: 100 * 1024 * 1024, // offer disk streaming above 100 MB
        PEER_PREFIX: 'DROPLINK-V1-'
    };

    var CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // no 0/O/1/I look-alikes

    var state = {
        peer: null,
        conn: null,
        myCode: '',
        targetCode: '',
        hostMode: false,          // true = we own a fixed ID and wait for a peer
        peerReady: false,

        // sending
        queue: [],                // File[]
        queueTotal: 0,
        queueDone: 0,
        queueConfirmed: 0,        // files the receiver verified with an ack
        queueBytes: 0,            // confirmed bytes in the current batch
        queueStartedAt: 0,        // when the current send batch started
        sending: false,
        sendAbort: false,
        currentFileId: null,

        // receiving
        incoming: null,           // see newIncoming() in transfer.js

        // confirmed-delivery handshake
        awaitReady: null,         // { id, resolve, timer } — waiting for receiver's 'ready'
        awaitAck: null,           // { id, resolve, timer } — waiting for receiver's 'ack'
        legacyPeer: false,        // peer never answered 'ready' -> pre-2.3 protocol
        lastFile: null,           // last file handed to sendFile(), for Retry
        lastSendResult: null,     // result object of the last sendFile()

        // connection bookkeeping
        attemptId: 0,
        retries: 0,
        idRetries: 0,
        hostEverOpened: false,
        abortedAttempt: -1,
        connTimer: null,
        iceTimer: null,
        route: null,

        // ui
        lastUiUpdate: 0,
        uiFrame: null,
        toastTimer: null,
        objectUrls: [],
        busyUnload: false
    };

    /* ---------------------------------------------------------------------- */
    /* DOM                                                                     */
    /* ---------------------------------------------------------------------- */
    var $ = function (id) { return document.getElementById(id); };

    var statusBadge = $('status-badge');
    var statusText = $('status-text');
    var localHint = $('local-hint');
    var localHintText = $('local-hint-text');
    var btnFixLocal = $('btn-fix-local');
    var errorBanner = $('error-banner');
    var errorText = $('error-text');
    var toast = $('toast');

    var panelSender = $('panel-sender');
    var panelJoin = $('panel-join');
    var panelConnected = $('panel-connected');
    var panelTransfer = $('panel-transfer');
    var panelComplete = $('panel-complete');
    var panels = [panelSender, panelJoin, panelConnected, panelTransfer, panelComplete];

    var displayCode = $('display-code');
    var btnCopyCode = $('btn-copy-code');
    var btnCopyLink = $('btn-copy-link');
    var btnSwitchToJoin = $('btn-switch-to-join');
    var btnSwitchToSender = $('btn-switch-to-sender');
    var inputCode = $('input-code');
    var btnConnect = $('btn-connect');
    var dropzone = $('dropzone');
    var fileInput = $('file-input');
    var btnSendAnother = $('btn-send-another');
    var btnDisconnect = $('btn-disconnect');
    var btnCancelTransfer = $('btn-cancel-transfer');
    var btnRetryConn = $('btn-retry-conn');
    var connectedPeerCode = $('connected-peer-code');
    var queuePill = $('queue-pill');

    var progressWrap = $('progress-wrap');
    var progressFill = $('progress-fill');
    var transferFileName = $('transfer-file-name');
    var transferFileSize = $('transfer-file-size');
    var transferPercent = $('transfer-percent');
    var transferSpeed = $('transfer-speed');
    var transferBytes = $('transfer-bytes');
    var transferEta = $('transfer-eta');
    var transferDirectionText = $('transfer-direction-text');
    var completeTitle = $('complete-title');
    var completeDetailText = $('complete-detail-text');
    var mediaPreviewContainer = $('media-preview-container');
    var manualDownloadWrap = $('manual-download-wrap');
    var manualDownloadBtn = $('manual-download-btn');
    var diskPrompt = $('disk-prompt');
    var diskPromptText = $('disk-prompt-text');
    var btnSaveDisk = $('btn-save-disk');
    var btnMemoryMode = $('btn-memory-mode');
    var btnRetrySend = $('btn-retry-send');
    var transferWait = $('transfer-wait');

    /* ---------------------------------------------------------------------- */
    /* Small utilities                                                         */
    /* ---------------------------------------------------------------------- */

    function showPanel(panel) {
        if (panel !== panelJoin && typeof stopQrScanner === 'function') stopQrScanner();
        for (var i = 0; i < panels.length; i++) panels[i].classList.remove('active');
        panel.classList.add('active');
        var heading = document.querySelector('.workspace-heading h2');
        var step = document.querySelector('.workspace-index');
        var labels = { 'panel-sender': ['Connect a device', '01 / 03'], 'panel-join': ['Connect a device', '01 / 03'], 'panel-connected': ['Ready to share', '02 / 03'], 'panel-transfer': ['Transfer in progress', '03 / 03'], 'panel-complete': ['Transfer complete', '03 / 03'] };
        var label = labels[panel.id];
        if (label && heading && step) { heading.textContent = label[0]; step.textContent = label[1]; }
    }

    function currentPanel() {
        for (var i = 0; i < panels.length; i++) {
            if (panels[i].classList.contains('active')) return panels[i];
        }
        return null;
    }

    function setStatus(text, kind) {
        statusText.textContent = text;
        statusBadge.className = 'status-badge' + (kind ? ' ' + kind : '');
    }

    function showError(msg) {
        errorText.textContent = msg;
        errorBanner.classList.remove('hidden');
    }

    function hideError() {
        errorBanner.classList.add('hidden');
    }

    function showToast(msg) {
        toast.textContent = msg;
        toast.classList.add('show');
        if (state.toastTimer) clearTimeout(state.toastTimer);
        state.toastTimer = setTimeout(function () {
            toast.classList.remove('show');
        }, 2600);
    }

    function formatBytes(bytes) {
        if (!bytes || bytes < 0) return '0 B';
        var k = 1024;
        var sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
        var i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
        var value = bytes / Math.pow(k, i);
        return (i === 0 ? value.toFixed(0) : value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)) + ' ' + sizes[i];
    }

    function formatDuration(seconds) {
        if (!isFinite(seconds) || seconds < 0) return '—';
        seconds = Math.round(seconds);
        if (seconds < 60) return seconds + 's';
        var m = Math.floor(seconds / 60);
        var s = seconds % 60;
        if (m < 60) return m + 'm ' + s + 's';
        var h = Math.floor(m / 60);
        return h + 'h ' + (m % 60) + 'm';
    }

    function generateCode() {
        var result = '';
        if (window.crypto && window.crypto.getRandomValues) {
            var buf = new Uint8Array(6);
            window.crypto.getRandomValues(buf);
            for (var i = 0; i < 6; i++) result += CODE_ALPHABET[buf[i] % CODE_ALPHABET.length];
        } else {
            for (var j = 0; j < 6; j++) result += CODE_ALPHABET.charAt(Math.floor(Math.random() * CODE_ALPHABET.length));
        }
        return result;
    }

    function shareUrlFor(code) {
        return window.location.origin + window.location.pathname + '?code=' + encodeURIComponent(code);
    }

    function trackObjectUrl(url) {
        state.objectUrls.push(url);
        return url;
    }

    function releaseObjectUrls() {
        for (var i = 0; i < state.objectUrls.length; i++) {
            try { URL.revokeObjectURL(state.objectUrls[i]); } catch (_) {}
        }
        state.objectUrls = [];
    }

    // Clipboard with a legacy fallback (works on http:// and older Safari)
    function copyText(text) {
        if (navigator.clipboard && window.isSecureContext) {
            return navigator.clipboard.writeText(text).catch(function () { return legacyCopy(text); });
        }
        return legacyCopy(text);
    }

    function legacyCopy(text) {
        return new Promise(function (resolve, reject) {
            try {
                var ta = document.createElement('textarea');
                ta.value = text;
                ta.setAttribute('readonly', '');
                ta.style.position = 'fixed';
                ta.style.top = '-1000px';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.select();
                ta.setSelectionRange(0, text.length);
                var ok = document.execCommand('copy');
                document.body.removeChild(ta);
                ok ? resolve() : reject(new Error('copy blocked'));
            } catch (err) {
                reject(err);
            }
        });
    }

    // MIME resolution — some browsers report an empty type for common files
    var MIME_MAP = {
        jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
        webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml', bmp: 'image/bmp',
        heic: 'image/heic', heif: 'image/heif', ico: 'image/x-icon', tif: 'image/tiff',
        tiff: 'image/tiff', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
        mkv: 'video/x-matroska', avi: 'video/x-msvideo', '3gp': 'video/3gpp',
        m4v: 'video/x-m4v', mpeg: 'video/mpeg', mpg: 'video/mpeg',
        mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
        m4a: 'audio/mp4', flac: 'audio/flac', aac: 'audio/aac', opus: 'audio/opus',
        pdf: 'application/pdf', zip: 'application/zip', rar: 'application/vnd.rar',
        '7z': 'application/x-7z-compressed', tar: 'application/x-tar',
        gz: 'application/gzip', txt: 'text/plain', csv: 'text/csv', json: 'application/json',
        md: 'text/markdown', html: 'text/html', css: 'text/css', js: 'text/javascript',
        doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        apk: 'application/vnd.android.package-archive', exe: 'application/vnd.microsoft.portable-executable'
    };

    function getMimeType(filename, fileType) {
        if (fileType && fileType !== 'application/octet-stream') return fileType;
        var ext = (String(filename).split('.').pop() || '').toLowerCase();
        return MIME_MAP[ext] || fileType || 'application/octet-stream';
    }

    function uid() {
        return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    }

    /* ---------------------------------------------------------------------- */
    /* Chunk sizing & prefetch read                                            */
    /* ---------------------------------------------------------------------- */

    function pickChunkSize(conn) {
        var max = 0;
        try {
            if (conn && conn.peerConnection && conn.peerConnection.sctp) {
                max = conn.peerConnection.sctp.maxMessageSize || 0;
            }
        } catch (_) { max = 0; }
        if (!max || !isFinite(max) || max <= CFG.CHUNK_MIN) return CFG.CHUNK_FALLBACK;
        return Math.max(CFG.CHUNK_MIN, Math.min(CFG.CHUNK_MAX, Math.floor(max) - CFG.HEADER));
    }

    // Read one chunk off the File and frame it: [4-byte index][payload]
    function readChunk(file, index, chunkSize) {
        var start = index * chunkSize;
        var end = Math.min(start + chunkSize, file.size);
        return file.slice(start, end).arrayBuffer().then(function (buf) {
            var packet = new Uint8Array(CFG.HEADER + buf.byteLength);
            new DataView(packet.buffer).setUint32(0, index, false);
            packet.set(new Uint8Array(buf), CFG.HEADER);
            return packet.buffer;
        });
    }

    /* ---------------------------------------------------------------------- */
    /* Backpressure                                                            */
    /* ---------------------------------------------------------------------- */

    function makeDrainGate(dc) {
        try { dc.bufferedAmountLowThreshold = CFG.LOW_WATER; } catch (_) {}

        return function waitForDrain() {
            if (!dc || dc.readyState !== 'open') return null;
            if (dc.bufferedAmount <= CFG.HIGH_WATER) return null;

            return new Promise(function (resolve) {
                var settled = false;
                var poll = null;
                var guard = null;

                function finish() {
                    if (settled) return;
                    settled = true;
                    try { dc.removeEventListener('bufferedamountlow', finish); } catch (_) {}
                    if (poll) clearInterval(poll);
                    if (guard) clearTimeout(guard);
                    resolve();
                }

                dc.addEventListener('bufferedamountlow', finish);
                // Belt and braces: the event is not guaranteed if the buffer
                // drains between our check and the listener attachment.
                poll = setInterval(function () {
                    if (dc.bufferedAmount <= CFG.HIGH_WATER || dc.readyState !== 'open') finish();
                }, 8);
                guard = setTimeout(finish, 3000);
            });
        };
    }

    /* ---------------------------------------------------------------------- */
    /* Progress tracking (EMA speed + ETA)                                     */
    /* ---------------------------------------------------------------------- */

    function createProgress(totalBytes, startTime) {
        return {
            start: startTime || performance.now(),
            total: totalBytes,
            lastBytes: 0,
            lastTime: performance.now(),
            ema: 0,
            peak: 0
        };
    }

    function pushProgress(p, bytesDone, opts) {
        opts = opts || {};
        var now = performance.now();
        if (!opts.force && now - state.lastUiUpdate < CFG.UI_INTERVAL) {
            return;
        }
        state.lastUiUpdate = now;

        // instantaneous rate over the last window, smoothed with an EMA
        var dt = Math.max((now - p.lastTime) / 1000, 0.001);
        var inst = (bytesDone - p.lastBytes) / dt;
        if (inst < 0) inst = 0;
        p.ema = p.ema > 0 ? (p.ema * 0.65 + inst * 0.35) : inst;
        if (p.ema > p.peak) p.peak = p.ema;
        p.lastBytes = bytesDone;
        p.lastTime = now;

        var percent = p.total > 0 ? Math.min(100, Math.round((bytesDone / p.total) * 100)) : 100;
        var remaining = Math.max(p.total - bytesDone, 0);
        var eta = p.ema > 1024 ? remaining / p.ema : Infinity;

        var speedText = (p.ema > 0 && p.total > 65536) ? formatBytes(p.ema) + '/s' : (p.total > 65536 ? '0 B/s' : '—');
        var bytesText = formatBytes(bytesDone) + ' / ' + formatBytes(p.total);
        var etaText = percent >= 100 ? 'Done' : (isFinite(eta) && p.total > 65536 ? '~' + formatDuration(eta) : '—');

        if (state.uiFrame) cancelAnimationFrame(state.uiFrame);
        state.uiFrame = requestAnimationFrame(function () {
            state.uiFrame = null;
            progressFill.style.width = percent + '%';
            progressWrap.setAttribute('aria-valuenow', String(percent));
            transferPercent.textContent = percent + '%';
            transferSpeed.textContent = speedText;
            transferBytes.textContent = bytesText;
            transferEta.textContent = etaText;
        });
    }

    /* ---------------------------------------------------------------------- */
    /* Panels / transfer UI                                                    */
    /* ---------------------------------------------------------------------- */

    function resetTransferUi(file, direction, index, total) {
        transferFileName.textContent = file.name;
        transferFileSize.textContent = formatBytes(file.size) + (file.type ? ' • ' + file.type : '');
        transferDirectionText.textContent = direction;
        progressFill.style.width = '0%';
        progressWrap.setAttribute('aria-valuenow', '0');
        transferPercent.textContent = '0%';
        transferSpeed.textContent = '0 B/s';
        transferBytes.textContent = '0 / ' + formatBytes(file.size);
        transferEta.textContent = '—';

        if (total && total > 1) {
            queuePill.classList.remove('hidden');
            queuePill.textContent = 'File ' + index + ' of ' + total;
        } else {
            queuePill.classList.add('hidden');
        }
        showPanel(panelTransfer);
    }

    function clearPreview() {
        mediaPreviewContainer.innerHTML = '';
        mediaPreviewContainer.classList.add('hidden');
        manualDownloadWrap.classList.add('hidden');
        releaseObjectUrls();
    }

    /* ---------------------------------------------------------------------- */
    /* Connection route detection                                              */
    /* ---------------------------------------------------------------------- */

    function detectRoute(conn) {
        var pc = conn && conn.peerConnection;
        if (!pc || !pc.getStats) return Promise.resolve(null);

        return pc.getStats().then(function (stats) {
            var pair = null;
            stats.forEach(function (report) {
                if (report.type === 'candidate-pair' && report.state === 'succeeded' &&
                    (report.nominated || report.selected)) {
                    pair = report;
                }
            });
            if (!pair) return null;
            var local = stats.get(pair.localCandidateId);
            var remote = stats.get(pair.remoteCandidateId);
            var localType = local ? local.candidateType : '';
            var remoteType = remote ? remote.candidateType : '';
            var type = 'srflx';
            if (localType === 'relay' || remoteType === 'relay') type = 'relay';
            else if (localType === 'host' && remoteType === 'host') type = 'host';
            return { type: type, localType: localType, remoteType: remoteType };
        }).catch(function () { return null; });
    }

    function describeRoute(route) {
        if (!route) return 'Connected to peer!';
        if (route.type === 'host') return '🚀 Direct local link (fastest)';
        if (route.type === 'relay') return '🔄 Relay mode (reliable, slower)';
        return '🌐 Direct P2P link active';
    }

    /* ---------------------------------------------------------------------- */
    /* Peer lifecycle                                                          */
    /* ---------------------------------------------------------------------- */

