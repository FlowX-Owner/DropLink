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
        state.queueConfirmed = 0;
        state.queueBytes = 0;
        state.queueStartedAt = performance.now();
        showBusyUnload();

        // Sequential worker: one file at a time. A file counts as finished only
        // after the receiver confirmed it (unless the peer runs an old DropLink
        // that never confirms — then we fall back to the legacy behaviour).
        var next = function () {
            if (state.sendAbort || !isConnected()) return Promise.resolve('stopped');
            var file = state.queue.shift();
            if (!file) return Promise.resolve('done');
            var offerId = uid();
            resetTransferUi(file, 'Waiting for the other device to accept...', state.queueDone + 1, state.queueTotal);
            showTransferWait('Waiting for the other device to accept this file…');
            return requestFileApproval(file, offerId).then(function (approval) {
                hideTransferWait();
                if (!approval.accepted) {
                    state.queue = [];
                    if (!state.sendAbort) {
                        showError(approval.reason || 'The other device declined the file.');
                        showPanel(panelConnectedSafe());
                    }
                    return null;
                }
                return sendFile(file, offerId);
            }).then(function (res) {
                state.lastSendResult = res;
                if (!res || !res.ok) return 'stopped';
                if (!res.delivered) {
                    if (res.ack && res.ack.cancelled) return 'stopped';
                    state.lastFile = file;
                    return 'failed';
                }
                if (res.ack && res.ack.ok) {
                    state.queueConfirmed++;
                    state.queueBytes += file.size;
                }
                return next();
            });
        };

        next().then(function (outcome) {
            state.sending = false;
            hideBusyUnload();
            hideTransferWait();

            if (outcome === 'stopped') {
                state.queueDone = 0;
                state.queueTotal = 0;
                return;
            }

            var count = state.queueDone;
            var confirmed = state.queueConfirmed || 0;
            var elapsed = (performance.now() - (state.queueStartedAt || performance.now())) / 1000;
            state.queueDone = 0;
            state.queueTotal = 0;

            if (outcome === 'failed') {
                showFailedComplete(state.lastSendResult, state.lastFile);
                return;
            }

            manualDownloadWrap.classList.add('hidden');
            mediaPreviewContainer.classList.add('hidden');
            btnRetrySend.classList.add('hidden');

            if (confirmed === count && confirmed > 0) {
                var speed = elapsed > 0 && state.queueBytes > 0 ? state.queueBytes / elapsed : 0;
                completeTitle.textContent = count > 1 ? 'All files delivered!' : 'Delivered! ✅';
                completeDetailText.textContent =
                    (count > 1 ? count + ' files · ' : '') +
                    (state.queueBytes > 0 ? formatBytes(state.queueBytes) + ' · ' : '') +
                    formatDuration(elapsed) +
                    (speed > 1024 ? ' (' + formatBytes(speed) + '/s avg)' : '') +
                    ' — the other device confirmed receipt ✅';
            } else {
                completeTitle.textContent = count > 1 ? 'All files sent!' : 'Transfer complete!';
                completeDetailText.textContent = count > 1
                    ? count + ' files were sent directly to your peer.'
                    : 'File sent directly to your peer.';
            }
            showPanel(panelComplete);
            showToast(confirmed === count && confirmed > 0 ? 'Delivered and confirmed' : (count > 1 ? count + ' files sent' : 'File sent'));
        }).catch(function (err) {
            console.error('Send queue error', err);
            state.sending = false;
            hideBusyUnload();
            hideTransferWait();
            showError('Transfer failed: ' + (err && err.message ? err.message : err));
            showPanel(panelConnectedSafe());
        });
    }

    function showFailedComplete(res, file) {
        var name = file ? file.name : 'the file';
        var ack = res && res.ack;
        btnRetrySend.classList.remove('hidden');
        manualDownloadWrap.classList.add('hidden');
        mediaPreviewContainer.classList.add('hidden');

        if (ack && ack.error) {
            completeTitle.textContent = 'Delivery failed ⚠️';
            completeDetailText.textContent = 'The other device could not save "' + name + '": ' + ack.error +
                '. The file may be incomplete there — please send it again.';
            showToast('Receiver could not save the file');
        } else {
            completeTitle.textContent = 'Sent — not confirmed ⚠️';
            completeDetailText.textContent = '"' + name + '" was fully sent, but the other device did not confirm receipt in time. ' +
                'It may still have been saved — check the other device, or send it again to be sure.';
            showToast('No confirmation from the other device');
        }
        showPanel(panelComplete);
    }

    function retrySend() {
        var file = state.lastFile;
        if (!file) { showToast('Nothing to retry'); return; }
        if (!isConnected()) { showToast('Not connected to a device'); return; }
        hideError();
        btnRetrySend.classList.add('hidden');
        state.lastFile = null;
        state.lastSendResult = null;
        state.queue.unshift(file);
        runSendQueue();
    }

    function panelConnectedSafe() {
        return isConnected() ? panelConnected : (state.hostMode ? panelSender : panelJoin);
    }

    /* ---------------------------------------------------------------------- */
    /* Delivery handshake helpers                                              */
    /* ---------------------------------------------------------------------- */

    function showTransferWait(text) {
        if (!transferWait) return;
        var label = document.getElementById('transfer-wait-text');
        if (label) label.textContent = text;
        transferWait.classList.remove('hidden');
    }

    function hideTransferWait() {
        if (transferWait) transferWait.classList.add('hidden');
    }

    // Sender waits for the receiver's 'ready' before streaming, so big files
    // can be written straight to disk on the receiving side. Old receivers
    // never answer — after READY_TIMEOUT we continue in legacy memory mode.
    function waitForReady(fileId) {
        return new Promise(function (resolve) {
            var settled = false;
            var timer = setTimeout(function () {
                finish({ mode: 'memory', legacy: true });
            }, CFG.READY_TIMEOUT);
            function finish(info) {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                state.awaitReady = null;
                resolve(info);
            }
            state.awaitReady = { id: fileId, resolve: finish, timer: timer };
        });
    }

    function onReady(msg) {
        var w = state.awaitReady;
        if (!w) return;
        if (msg.id && w.id && msg.id !== w.id) return;
        clearTimeout(w.timer);
        state.awaitReady = null;
        w.resolve({ mode: msg.mode === 'disk' ? 'disk' : 'memory', legacy: false });
    }

    // Bigger files get a longer confirmation window: assembling (or closing)
    // a multi-GB file on the receiver takes real time.
    function ackTimeoutFor(size) {
        var extra = size > 100 * 1024 * 1024 ? Math.ceil(size / (100 * 1024 * 1024)) * 5000 : 0;
        return Math.min(120000, CFG.ACK_TIMEOUT + extra);
    }

    function waitForAck(fileId, timeoutMs) {
        return new Promise(function (resolve) {
            var settled = false;
            var timer = setTimeout(function () {
                finish({ ok: false, timeout: true });
            }, timeoutMs);
            function finish(ack) {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                state.awaitAck = null;
                resolve(ack);
            }
            state.awaitAck = { id: fileId, resolve: finish, timer: timer };
        });
    }

    function cancelPendingHandshakes() {
        cancelFileApprovals(true);
        if (state.awaitReady) {
            var r = state.awaitReady;
            state.awaitReady = null;
            clearTimeout(r.timer);
            r.resolve({ mode: 'memory', legacy: true, cancelled: true });
        }
        if (state.awaitAck) {
            var a = state.awaitAck;
            state.awaitAck = null;
            clearTimeout(a.timer);
            a.resolve({ ok: false, cancelled: true, error: 'cancelled' });
        }
    }

    // Called when the peer connection dies (close / failure).
    function onPeerGone() {
        cancelPendingHandshakes();
        abortIncomingDisk();
    }

    function abortIncomingDisk() {
        var t = state.incoming;
        if (!t) return;
        if (t.decideTimer) { clearTimeout(t.decideTimer); t.decideTimer = null; }
        if (t.writable) {
            try { t.writable.abort(); } catch (_) {}
            t.writable = null;
        }
        if (diskPrompt) diskPrompt.classList.add('hidden');
    }

    /* ---------------------------------------------------------------------- */
    /* Sending                                                                 */
    /* ---------------------------------------------------------------------- */

    function sendFile(file, approvedId) {
        return new Promise(function (resolve, reject) {
            var conn = state.conn;
            var dc = conn && conn.dataChannel;
            if (!dc || dc.readyState !== 'open') {
                resolve({ ok: false, reason: 'not connected' });
                return;
            }

            state.queueDone++;
            state.lastFile = file;
            var fileId = approvedId || uid();
            state.currentFileId = fileId;

            var chunkSize = pickChunkSize(conn);
            var totalChunks = Math.ceil(file.size / chunkSize);
            var mime = getMimeType(file.name, file.type);

            resetTransferUi(file, 'Sending "' + file.name + '" to peer...',
                state.queueDone, state.queueTotal);
            showTransferWait('Waiting for the other device to get ready…');

            var progress = createProgress(file.size);
            var waitForDrain = makeDrainGate(dc);

            // 1. metadata — the receiver answers with { t:'ready', mode }
            conn.send(JSON.stringify({
                t: 'meta', id: fileId, name: file.name, size: file.size,
                mime: mime, chunks: totalChunks, chunkSize: chunkSize
            }));

            waitForReady(fileId).then(function (ready) {
                if (ready.cancelled || state.sendAbort) {
                    resolve({ ok: false, reason: 'cancelled' });
                    return;
                }
                if (!state.conn || state.conn !== conn || !isConnected()) {
                    resolve({ ok: false, reason: 'connection lost' });
                    return;
                }
                state.legacyPeer = !!ready.legacy;
                hideTransferWait();
                if (ready.legacy) {
                    transferDirectionText.textContent = 'Sending "' + file.name + '" to peer...';
                }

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
                    var ready2 = gate ? gate.then(done) : done();
                    return ready2;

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

                return pump().then(function (result) {
                    if (result && (result.aborted || result.lost)) {
                        try { conn.send(JSON.stringify({ t: 'cancel', id: fileId })); } catch (_) {}
                        state.queueDone = Math.max(state.queueDone - 1, 0);
                        resolve({ ok: false, reason: result.aborted ? 'cancelled' : 'connection lost' });
                        return;
                    }

                    pushProgress(progress, file.size, { force: true });

                    // 3. completion signal, sent after the buffer drains so ordering
                    //    with the last data chunk is guaranteed.
                    var finalGate = waitForDrain();
                    return (finalGate || Promise.resolve()).then(function () {
                        if (!isConnected()) { resolve({ ok: false, reason: 'connection lost' }); return; }
                        try { conn.send(JSON.stringify({ t: 'done', id: fileId })); } catch (_) {}

                        // 4. delivery confirmation
                        if (ready.legacy) {
                            // Pre-2.3 receiver: never sends a verified ack.
                            resolve({ ok: true, delivered: true, legacy: true });
                            return;
                        }
                        transferDirectionText.textContent = 'Sent — waiting for the other device to confirm…';
                        showTransferWait('Waiting for delivery confirmation…');
                        return waitForAck(fileId, ackTimeoutFor(file.size)).then(function (ack) {
                            hideTransferWait();
                            var delivered = !!ack.ok;
                            if (delivered && typeof ack.bytes === 'number' && ack.bytes !== file.size) {
                                delivered = false;
                                ack.error = 'receiver got ' + formatBytes(ack.bytes) + ' of ' + formatBytes(file.size);
                            }
                            resolve({ ok: true, delivered: delivered, ack: ack });
                        });
                    });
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
            if (msg.t === 'file-offer') onFileOffer(msg);
            else if (msg.t === 'file-offer-response') onFileOfferResponse(msg);
            else if (msg.t === 'file-offer-cancel') onFileOfferCancel(msg);
            else if (msg.t === 'meta') onMeta(msg);
            else if (msg.t === 'ready') onReady(msg);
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

        var payload = bytes.slice(CFG.HEADER);

        if (t.mode === 'disk' && t.writable) {
            // Queue disk writes; pending writes can still use memory if storage is slower than the network.
            diskWrite(t, payload);
            t.bytes += payload.byteLength;
            t.count++;
        } else if (t.parts && !t.parts[idx]) {
            // Copy out of the transport buffer: keeps memory tidy and makes the
            // parts safe to hand straight to Blob later (or flush to disk if
            // the user picks a save location mid-transfer).
            t.parts[idx] = payload;
            t.bytes += payload.byteLength;
            t.count++;
        }

        pushProgress(t.progress, t.bytes);
    }

    function canDiskSave() {
        return typeof window.showSaveFilePicker === 'function';
    }

    function onMeta(msg) {
        if (!msg.name || typeof msg.size !== 'number') return;
        if (!consumeFileApproval(msg)) {
            sendAckFail({ id: msg.id }, 'File was not accepted on this device');
            showToast('File blocked: acceptance is required');
            return;
        }

        // A new file starting while one is in flight: drop the old one
        abortIncomingDisk();
        var chunks = Math.max(0, msg.chunks | 0) || Math.ceil(msg.size / (msg.chunkSize || CFG.CHUNK_FALLBACK));
        state.incoming = {
            id: msg.id,
            name: msg.name,
            size: msg.size,
            mime: msg.mime || 'application/octet-stream',
            chunks: chunks,
            chunkSize: msg.chunkSize || CFG.CHUNK_FALLBACK,
            parts: new Array(chunks),
            bytes: 0,
            count: 0,
            done: false,
            startedAt: performance.now(),
            progress: createProgress(msg.size),
            // delivery / disk-streaming bookkeeping
            mode: 'memory',           // 'pending' | 'memory' | 'disk'
            readySent: false,
            decideTimer: null,
            writable: null,
            writeChain: Promise.resolve(),
            fileHandle: null,
            diskError: null
        };
        var t = state.incoming;

        clearPreview();
        resetTransferUi(
            { name: msg.name, size: msg.size, type: msg.mime },
            'Receiving "' + msg.name + '" directly from peer...',
            1, 1
        );
        queuePill.classList.add('hidden');
        showBusyUnload();

        // Big file + a browser that can write to disk? Offer the low-memory path.
        if (msg.size >= CFG.DISK_PROMPT_BYTES && canDiskSave()) {
            t.mode = 'pending';
            diskPromptText.textContent = '"' + msg.name + '" is ' + formatBytes(msg.size) +
                '. Save directly to disk if supported. Memory use can still rise on slow storage.';
            btnSaveDisk.disabled = false;
            btnSaveDisk.textContent = '💾 Save straight to disk';
            diskPrompt.classList.remove('hidden');
            transferDirectionText.textContent = 'Waiting for you to choose how to receive "' + msg.name + '"…';
            t.decideTimer = setTimeout(function () {
                chooseMemoryReceive(true);
            }, CFG.RECEIVER_DECIDE_MS);
        } else {
            sendReady(t, 'memory');
        }
    }

    function sendReady(t, mode) {
        if (!t || t.readySent) return;
        t.readySent = true;
        if (t.decideTimer) { clearTimeout(t.decideTimer); t.decideTimer = null; }
        t.mode = mode;
        if (isConnected()) {
            try { state.conn.send(JSON.stringify({ t: 'ready', id: t.id, mode: mode })); } catch (_) {}
        }
    }

    function chooseDiskSave() {
        var t = state.incoming;
        if (!t || t.done || t.mode === 'disk' || !canDiskSave()) return;
        btnSaveDisk.disabled = true;
        btnSaveDisk.textContent = 'Opening save dialog…';

        window.showSaveFilePicker({ suggestedName: t.name }).then(function (handle) {
            return handle.createWritable().then(function (writable) {
                if (!state.incoming || state.incoming !== t || t.done) {
                    try { writable.abort(); } catch (_) {}
                    return;
                }
                t.writable = writable;
                t.fileHandle = handle;
                t.mode = 'disk';

                // Flush anything already buffered in memory, in order.
                var parts = t.parts;
                t.parts = null;
                if (parts) {
                    for (var i = 0; i < parts.length; i++) {
                        if (parts[i]) { diskWrite(t, parts[i]); parts[i] = null; }
                    }
                }

                if (t.decideTimer) { clearTimeout(t.decideTimer); t.decideTimer = null; }
                diskPrompt.classList.add('hidden');
                transferDirectionText.textContent = 'Receiving "' + t.name + '" — writing straight to disk…';
                if (!t.readySent) sendReady(t, 'disk');
            });
        }).catch(function (err) {
            btnSaveDisk.disabled = false;
            btnSaveDisk.textContent = '💾 Save straight to disk';
            if (err && err.name === 'AbortError') {
                showToast('No location chosen — tap again, or receive normally');
                return;
            }
            console.warn('Disk save unavailable, falling back to memory', err);
            showToast('Disk save failed — receiving in memory instead');
            chooseMemoryReceive(false);
        });
    }

    function chooseMemoryReceive(auto) {
        var t = state.incoming;
        if (!t || t.done || t.mode === 'disk') return;
        if (diskPrompt) diskPrompt.classList.add('hidden');
        if (!auto && !t.readySent) {
            transferDirectionText.textContent = 'Receiving "' + t.name + '" directly from peer...';
        }
        if (auto && t.mode === 'pending') {
            transferDirectionText.textContent = 'Receiving "' + t.name + '" directly from peer...';
        }
        sendReady(t, 'memory');
    }

    function diskWrite(t, buf) {
        t.writeChain = t.writeChain.then(function () {
            if (t.diskError) return;
            return t.writable.write(buf);
        }).catch(function (err) {
            if (!t.diskError) t.diskError = err;
            console.error('Disk write failed', err);
        });
    }

    function onDone(msg) {
        var t = state.incoming;
        if (!t || t.done) return;
        if (msg && msg.id && t.id && msg.id !== t.id) return;
        finalizeIncoming();
    }

    function onAck(msg) {
        var w = state.awaitAck;
        if (w && (!msg.id || !w.id || msg.id === w.id)) {
            clearTimeout(w.timer);
            state.awaitAck = null;
            var legacy = typeof msg.ok === 'undefined';
            w.resolve({
                ok: legacy ? true : !!msg.ok,
                bytes: msg.bytes,
                error: msg.error,
                legacy: legacy
            });
            return;
        }
        // Ack with nobody waiting (e.g. it arrived after our timeout)
        if (msg.ok === false) showToast('The other device could not save the file');
        else if (msg.ok === true) showToast('Delivery confirmed by the other device');
    }

    function onPeerCancel() {
        if (state.incoming && !state.incoming.done) {
            state.incoming.done = true;
            abortIncomingDisk();
            state.incoming = null;
            hideBusyUnload();
            showError('The sender cancelled this transfer.');
            showPanel(panelConnectedSafe());
        }
        cancelPendingHandshakes();
        state.sending = false;
        state.sendAbort = true;
    }

    // Receiver-side cancel (button on the transfer panel)
    function cancelReceiving() {
        var t = state.incoming;
        if (!t || t.done) return false;
        t.done = true;
        abortIncomingDisk();
        state.incoming = null;
        hideBusyUnload();
        if (isConnected()) {
            try { state.conn.send(JSON.stringify({ t: 'cancel', id: t.id })); } catch (_) {}
        }
        return true;
    }

    function sendAckOk(t, bytes, elapsedSec) {
        if (!isConnected()) return;
        try {
            state.conn.send(JSON.stringify({
                t: 'ack', id: t.id, ok: true, bytes: bytes,
                ms: Math.round((elapsedSec || 0) * 1000)
            }));
        } catch (_) {}
    }

    function sendAckFail(t, error) {
        if (!isConnected()) return;
        try {
            state.conn.send(JSON.stringify({
                t: 'ack', id: t.id, ok: false,
                error: String(error || 'unknown error').slice(0, 200)
            }));
        } catch (_) {}
    }

    function finalizeIncoming() {
        var t = state.incoming;
        if (!t || t.done) return;
        t.done = true;
        state.incoming = null;
        hideBusyUnload();
        if (t.decideTimer) { clearTimeout(t.decideTimer); t.decideTimer = null; }
        if (diskPrompt) diskPrompt.classList.add('hidden');

        pushProgress(t.progress, t.size, { force: true });

        if (t.bytes !== t.size) {
            var msg = 'incomplete: got ' + formatBytes(t.bytes) + ' of ' + formatBytes(t.size) +
                ' (' + t.count + ' of ' + t.chunks + ' chunks)';
            if (t.writable) { try { t.writable.abort(); } catch (_) {} t.writable = null; }
            sendAckFail(t, msg);
            showError('Transfer incomplete — ' + msg + '. This usually means the connection dropped mid-transfer.\n\nPlease send the file again.');
            showPanel(panelConnectedSafe());
            return;
        }

        if (t.mode === 'disk' && t.writable) finalizeDiskIncoming(t);
        else finalizeMemoryIncoming(t);
    }

    function finalizeDiskIncoming(t) {
        transferDirectionText.textContent = 'Finishing — closing the file…';
        showTransferWait('Closing the file on disk…');

        t.writeChain.then(function () {
            if (t.diskError) throw t.diskError;
            return t.writable.close();
        }).then(function () {
            hideTransferWait();
            var elapsed = (performance.now() - t.startedAt) / 1000;
            var avgSpeed = elapsed > 0 ? t.size / elapsed : 0;
            sendAckOk(t, t.bytes, elapsed);

            clearPreview();
            var filePromise = (t.fileHandle && t.fileHandle.getFile)
                ? Promise.resolve(t.fileHandle.getFile()).catch(function () { return null; })
                : Promise.resolve(null);

            filePromise.then(function (f) {
                if (f) {
                    try { renderPreview(trackObjectUrl(URL.createObjectURL(f)), t.mime, t.name); } catch (_) {}
                }
                manualDownloadWrap.classList.add('hidden');
                btnRetrySend.classList.add('hidden');
                completeTitle.textContent = 'File saved! ✅';
                completeDetailText.textContent = '"' + t.name + '" · ' + formatBytes(t.size) +
                    ' saved to the location you chose' +
                    ' in ' + formatDuration(elapsed) +
                    (avgSpeed > 1024 ? ' (' + formatBytes(avgSpeed) + '/s avg)' : '');
                showPanel(panelComplete);
                showToast('File saved to disk — sender notified ✅');
            });
        }).catch(function (err) {
            hideTransferWait();
            try { if (t.writable) t.writable.abort(); } catch (_) {}
            t.writable = null;
            sendAckFail(t, 'could not write to disk' + (err && err.message ? ': ' + err.message : ''));
            showError('Saving to disk failed: ' + (err && err.message ? err.message : err) +
                '\n\nAsk the sender to send the file again — this time tap "Receive normally".');
            showPanel(panelConnectedSafe());
        });
    }

    function finalizeMemoryIncoming(t) {
        var missing = 0;
        var parts = [];
        for (var i = 0; i < t.chunks; i++) {
            if (t.parts && t.parts[i]) parts.push(t.parts[i]);
            else missing++;
        }

        if (missing > 0) {
            sendAckFail(t, 'incomplete: ' + missing + ' of ' + t.chunks + ' chunks never arrived');
            showError('Transfer incomplete: ' + missing + ' of ' + t.chunks +
                ' chunks never arrived. This usually means the connection dropped mid-transfer.\n\nPlease send the file again.');
            showPanel(panelConnectedSafe());
            return;
        }

        var blob;
        try {
            blob = new Blob(parts, { type: t.mime || 'application/octet-stream' });
        } catch (e) {
            try {
                // Some browsers choke on individual parts above a few hundred MB
                blob = new Blob(parts.map(function (p) { return p.slice(); }), { type: t.mime });
            } catch (e2) {
                blob = null;
            }
        }
        t.parts = null;

        if (!blob || blob.size !== t.size) {
            sendAckFail(t, blob ? 'size mismatch after assembly' : 'could not assemble the file in memory');
            showError('This device could not hold "' + t.name + '" in memory (' + formatBytes(t.size) + ').\n\n' +
                'Close other tabs/apps to free memory and ask the sender to try again. On Chrome, big files can also be received straight to disk.');
            showPanel(panelConnectedSafe());
            return;
        }

        var url = trackObjectUrl(URL.createObjectURL(blob));
        var elapsed = (performance.now() - t.startedAt) / 1000;
        var avgSpeed = elapsed > 0 ? t.size / elapsed : 0;

        // auto-save
        autoDownload(url, t.name);

        renderPreview(url, t.mime, t.name);

        manualDownloadBtn.href = url;
        manualDownloadBtn.download = t.name;
        manualDownloadWrap.classList.remove('hidden');
        btnRetrySend.classList.add('hidden');

        sendAckOk(t, blob.size, elapsed);

        completeTitle.textContent = 'File received!';
        completeDetailText.textContent = '"' + t.name + '" · ' + formatBytes(blob.size) +
            ' in ' + formatDuration(elapsed) +
            (avgSpeed > 1024 ? ' (' + formatBytes(avgSpeed) + '/s avg)' : '') +
            ' — sender notified ✅';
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
