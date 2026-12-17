    function isConnected() {
        return !!(state.conn && state.conn.open && state.conn.dataChannel &&
                  state.conn.dataChannel.readyState === 'open');
    }

    function enqueueFiles(fileList) {
        if (!fileList || !fileList.length) return;
        if (!isConnected()) {
            showToast('Not connected to a device');
            return;
        }

        var added = 0;
        for (var i = 0; i < fileList.length; i++) {
            var f = fileList[i];
            if (!f || typeof f.size !== 'number') continue;
            state.queue.push(f);
            added++;
        }
        if (!added) return;

        state.queueTotal = state.queueDone + state.queue.length;
        if (!state.sending) runSendQueue();
    }

    function runSendQueue() {
        if (state.sending) return;
        if (!isConnected()) {
            showToast('Not connected to a device');
            return;
        }

        state.sending = true;
        state.sendAbort = false;
        state.queueTotal = state.queueDone + state.queue.length;
        showBusyUnload();

        // sequential worker: one file at a time, keeps the channel saturated
        // without interleaving metadata between files
        var next = function () {
            if (state.sendAbort || !isConnected()) return Promise.resolve(false);
            var file = state.queue.shift();
            if (!file) return Promise.resolve(true);
            return sendFile(file).then(function (ok) {
                if (!ok) return false;
                return next();
            });
        };

        next().then(function (finished) {
            state.sending = false;
            hideBusyUnload();
            if (!finished) { state.queueDone = 0; state.queueTotal = 0; return; }

            var count = state.queueDone;
            state.queueDone = 0;
            state.queueTotal = 0;

            completeTitle.textContent = count > 1 ? 'All files sent!' : 'Transfer complete!';
            completeDetailText.textContent = count > 1
                ? count + ' files were sent directly to your peer.'
                : 'File sent directly to your peer.';
            manualDownloadWrap.classList.add('hidden');
            mediaPreviewContainer.classList.add('hidden');
            showPanel(panelComplete);
            showToast(count > 1 ? count + ' files sent' : 'File sent');
        }).catch(function (err) {
            console.error('Send queue error', err);
            state.sending = false;
            hideBusyUnload();
            showError('Transfer failed: ' + (err && err.message ? err.message : err));
            showPanel(panelConnectedSafe());
        });
    }

    function panelConnectedSafe() {
        return isConnected() ? panelConnected : (state.hostMode ? panelSender : panelJoin);
    }

    function sendFile(file) {
        return new Promise(function (resolve, reject) {
            var conn = state.conn;
            var dc = conn && conn.dataChannel;
            if (!dc || dc.readyState !== 'open') {
                resolve(false);
                return;
            }

            state.queueDone++;
            var fileId = uid();
            state.currentFileId = fileId;

            var chunkSize = pickChunkSize(conn);
            var totalChunks = Math.ceil(file.size / chunkSize);
            var mime = getMimeType(file.name, file.type);

            resetTransferUi(file, 'Sending "' + file.name + '" to peer...',
                state.queueDone, state.queueTotal);

            var progress = createProgress(file.size);
            var waitForDrain = makeDrainGate(dc);

            // 1. metadata
            conn.send(JSON.stringify({
                t: 'meta', id: fileId, name: file.name, size: file.size,
                mime: mime, chunks: totalChunks, chunkSize: chunkSize
            }));

            // 2. prefetch pipeline
            var prefetched = [];
            var nextRead = 0;
            function scheduleRead() {
                if (nextRead < totalChunks) prefetched.push(readChunk(file, nextRead++, chunkSize));
            }
            var warm = Math.min(CFG.PREFETCH, totalChunks);
            for (var i = 0; i < warm; i++) scheduleRead();

            var sentBytes = 0;
            var index = 0;

            function pump() {
                if (state.sendAbort) return Promise.resolve({ aborted: true });
                if (!state.conn || state.conn !== conn || !isConnected()) {
                    return Promise.resolve({ lost: true });
                }
                if (index >= totalChunks) return Promise.resolve({ ok: true });

                // Backpressure first, then pull the pre-read packet
                var gate = waitForDrain();
                var ready = gate ? gate.then(done) : done();
                return ready;

                function done() {
                    return prefetched.shift().then(function (packet) {
                        if (state.sendAbort || !isConnected()) return { aborted: true };

                        try {
                            conn.send(packet);
                        } catch (sendErr) {
                            return Promise.reject(sendErr);
                        }

                        sentBytes += packet.byteLength - CFG.HEADER;
                        index++;
                        scheduleRead();
                        pushProgress(progress, sentBytes);
                        return pump();
                    });
                }
            }

            pump().then(function (result) {
                if (result && (result.aborted || result.lost)) {
                    try { conn.send(JSON.stringify({ t: 'cancel', id: fileId })); } catch (_) {}
                    state.queueDone = Math.max(state.queueDone - 1, 0);
                    resolve(false);
                    return;
                }

                pushProgress(progress, file.size, { force: true });

                // 3. completion signal, sent after the buffer drains so ordering
                //    with the last data chunk is guaranteed.
                var finalGate = waitForDrain();
                (finalGate || Promise.resolve()).then(function () {
                    if (!isConnected()) { resolve(false); return; }
                    try { conn.send(JSON.stringify({ t: 'done', id: fileId })); } catch (_) {}
                    resolve(true);
                });
            }).catch(function (err) {
                reject(err);
            });
        });
    }

    /* ---------------------------------------------------------------------- */
    /* Receiving                                                               */
    /* ---------------------------------------------------------------------- */

    function handleIncomingData(data) {
        if (typeof data === 'string') {
            var msg;
            try { msg = JSON.parse(data); } catch (_) { return; }
            if (!msg || !msg.t) return;
            if (msg.t === 'meta') onMeta(msg);
            else if (msg.t === 'done') onDone(msg);
            else if (msg.t === 'ack') onAck(msg);
            else if (msg.t === 'cancel') onPeerCancel(msg);
            else if (msg.t === 'text') receiveSharedText(msg);
            return;
        }

        var bytes = null;
        if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
        else if (data instanceof Uint8Array) bytes = data;
        else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        else return;

        var t = state.incoming;
        if (!t || t.done) return;
        if (bytes.byteLength < CFG.HEADER) return;

        var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        var idx = view.getUint32(0, false);
        if (idx >= t.chunks) return; // corrupt / out of range

        if (!t.parts[idx]) {
            // Copy out of the transport buffer: keeps memory tidy and makes the
            // parts safe to hand straight to Blob later.
            t.parts[idx] = bytes.slice(CFG.HEADER);
            t.bytes += bytes.byteLength - CFG.HEADER;
            t.count++;
        }

        pushProgress(t.progress, t.bytes);
    }

    function onMeta(msg) {
        if (!msg.name || typeof msg.size !== 'number') return;

        // A new file starting while one is in flight: drop the old one
        state.incoming = {
            id: msg.id,
            name: msg.name,
            size: msg.size,
            mime: msg.mime || 'application/octet-stream',
            chunks: Math.max(0, msg.chunks | 0) || Math.ceil(msg.size / (msg.chunkSize || CFG.CHUNK_FALLBACK)),
            chunkSize: msg.chunkSize || CFG.CHUNK_FALLBACK,
            parts: new Array(Math.max(0, msg.chunks | 0)),
            bytes: 0,
            count: 0,
            done: false,
            startedAt: performance.now(),
            progress: createProgress(msg.size)
        };

        clearPreview();
        resetTransferUi(
            { name: msg.name, size: msg.size, type: msg.mime },
            'Receiving "' + msg.name + '" directly from peer...',
            1, 1
        );
        queuePill.classList.add('hidden');
        showBusyUnload();
    }

    function onDone(msg) {
        var t = state.incoming;
        if (!t || t.done) return;
        if (msg && msg.id && t.id && msg.id !== t.id) return;
        finalizeIncoming();
    }

    function onAck() {
        // Receipt confirmation: the peer finished saving our file
        showToast('Saved on the other device');
    }

    function onPeerCancel() {
        if (state.incoming && !state.incoming.done) {
            state.incoming = null;
            hideBusyUnload();
            showError('The sender cancelled this transfer.');
            showPanel(panelConnectedSafe());
        }
        state.sending = false;
        state.sendAbort = true;
    }

    function finalizeIncoming() {
        var t = state.incoming;
        if (!t || t.done) return;
        t.done = true;
        state.incoming = null;
        hideBusyUnload();

        var missing = 0;
        var parts = [];
        for (var i = 0; i < t.chunks; i++) {
            if (t.parts[i]) parts.push(t.parts[i]);
            else missing++;
        }

        pushProgress(t.progress, t.size, { force: true });

        if (missing > 0) {
            showError('Transfer incomplete: ' + missing + ' of ' + t.chunks +
                ' chunks never arrived. This usually means the connection dropped mid-transfer.\n\nPlease send the file again.');
            showPanel(panelConnectedSafe());
            return;
        }

        var blob;
        try {
            blob = new Blob(parts, { type: t.mime || 'application/octet-stream' });
        } catch (e) {
            // Some browsers choke on individual parts above a few hundred MB
            blob = new Blob(parts.map(function (p) { return p.slice(); }), { type: t.mime });
        }
        t.parts = null;

        var url = trackObjectUrl(URL.createObjectURL(blob));
        var elapsed = (performance.now() - t.startedAt) / 1000;
        var avgSpeed = elapsed > 0 ? t.size / elapsed : 0;

        // auto-save
        autoDownload(url, t.name);

        renderPreview(url, t.mime, t.name);

        manualDownloadBtn.href = url;
        manualDownloadBtn.download = t.name;
        manualDownloadWrap.classList.remove('hidden');

        if (isConnected()) {
            try { state.conn.send(JSON.stringify({ t: 'ack', id: t.id })); } catch (_) {}
        }

        completeTitle.textContent = 'File received!';
        completeDetailText.textContent = '"' + t.name + '" · ' + formatBytes(blob.size) +
            ' in ' + formatDuration(elapsed) +
            (avgSpeed > 1024 ? ' (' + formatBytes(avgSpeed) + '/s avg)' : '') +
            (blob.size !== t.size ? ' ⚠️ size mismatch' : '');
        showPanel(panelComplete);
        showToast('File received');
    }

    function autoDownload(url, name) {
        try {
            var a = document.createElement('a');
            a.style.display = 'none';
            a.href = url;
            a.download = name || 'download';
            document.body.appendChild(a);
            a.click();
            setTimeout(function () { if (a.parentNode) a.parentNode.removeChild(a); }, 1000);
        } catch (e) {
            console.warn('Auto-download blocked', e);
        }
    }

    function renderPreview(url, mime, name) {
        mediaPreviewContainer.innerHTML = '';
        var el = null;

        if (mime.indexOf('image/') === 0) {
            el = document.createElement('img');
            el.src = url;
            el.alt = name;
            el.style.maxWidth = '100%';
            el.style.maxHeight = '260px';
            el.style.borderRadius = '12px';
            el.style.objectFit = 'contain';
            el.style.boxShadow = '0 4px 15px rgba(0,0,0,0.1)';
        } else if (mime.indexOf('video/') === 0) {
            el = document.createElement('video');
            el.src = url;
            el.controls = true;
            el.playsInline = true;
            el.preload = 'metadata';
            el.style.width = '100%';
            el.style.maxHeight = '280px';
            el.style.borderRadius = '12px';
            el.style.backgroundColor = '#000';
        } else if (mime.indexOf('audio/') === 0) {
            el = document.createElement('audio');
            el.src = url;
            el.controls = true;
            el.style.width = '100%';
        } else if (mime.indexOf('text/') === 0 && name.length < 120) {
            // small text preview
            el = document.createElement('iframe');
            el.src = url;
            el.style.width = '100%';
            el.style.height = '160px';
            el.style.border = '1px solid var(--border-light)';
            el.style.borderRadius = '12px';
            el.style.background = '#fff';
        }

        if (!el) {
            mediaPreviewContainer.classList.add('hidden');
            return;
        }
        mediaPreviewContainer.appendChild(el);
        mediaPreviewContainer.classList.remove('hidden');
    }

    /* ---------------------------------------------------------------------- */
    /* Busy guard (prevents accidental reload mid-transfer)                    */
    /* ---------------------------------------------------------------------- */

    function showBusyUnload() {
        if (state.busyUnload) return;
        state.busyUnload = true;
        window.addEventListener('beforeunload', beforeUnloadGuard);
    }

    function hideBusyUnload() {
        if (!state.busyUnload) return;
        state.busyUnload = false;
        window.removeEventListener('beforeunload', beforeUnloadGuard);
    }

    function beforeUnloadGuard(e) {
        e.preventDefault();
        e.returnValue = 'A transfer is still in progress. Leave anyway?';
        return e.returnValue;
    }

    /* ---------------------------------------------------------------------- */
    /* Boot                                                                    */
    /* ---------------------------------------------------------------------- */

