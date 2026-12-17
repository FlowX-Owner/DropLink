    function initApp() {
        if (window.location.protocol === 'file:') {
            showError('This page must be opened over http:// or https:// — QR links and clipboard copy will not work from a local file. Serve the folder (e.g. "python -m http.server") or host it, then open the http address.');
        }

        var params = new URLSearchParams(window.location.search);
        var codeParam = (params.get('code') || '').trim().toUpperCase();

        if (/^[A-Z0-9]{6}$/.test(codeParam)) {
            // Opened from a QR code or shared link -> join that device
            inputCode.value = codeParam;
            btnConnect.disabled = false;
            showPanel(panelJoin);
            setStatus('Connecting to ' + codeParam + '...', 'waiting');
            createPeer(null);
            btnConnect.disabled = true;
            initJoin(codeParam);
        } else {
            initHost();
        }
    }

    /* ---------------------------------------------------------------------- */
    /* Events                                                                  */
    /* ---------------------------------------------------------------------- */

    document.getElementById('btn-refresh-code').addEventListener('click', function () { revokePairingCode(); });

    btnCopyCode.addEventListener('click', function () {
        if (!state.myCode) return;
        copyText(state.myCode).then(function () {
            showToast('Code copied: ' + state.myCode);
        }).catch(function () {
            showToast('Copy failed — select the code manually');
        });
    });

    btnCopyLink.addEventListener('click', function () {
        if (!state.myCode) return;
        copyText(shareUrlFor(state.myCode)).then(function () {
            showToast('Pairing link copied');
        }).catch(function () {
            showToast('Copy failed — long-press the code instead');
        });
    });

    btnSwitchToJoin.addEventListener('click', function () {
        if (state.conn && state.conn.open) {
            showPanel(panelConnected);
            showToast('Disconnect first to change roles');
            return;
        }
        hideError();
        showPanel(panelJoin);
        setTimeout(function () { inputCode.focus(); }, 50);
    });

    btnSwitchToSender.addEventListener('click', function () {
        hideError();
        if (state.conn && state.conn.open) {
            showPanel(panelConnected);
            showToast('Disconnect first to change roles');
            return;
        }
        if (state.hostMode && state.myCode && state.peer && !state.peer.destroyed && !codeExpired()) {
            showPanel(panelSender);
        } else {
            initHost();
        }
    });

    inputCode.addEventListener('input', function (e) {
        var val = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
        if (e.target.value !== val) e.target.value = val;
        btnConnect.disabled = val.length !== 6;
    });

    inputCode.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && inputCode.value.length === 6 && !state.conn) {
            btnConnect.click();
        }
    });

    // Paste of a full link / code with spaces
    inputCode.addEventListener('paste', function (e) {
        var text = (e.clipboardData || window.clipboardData).getData('text') || '';
        var m = text.toUpperCase().match(/[A-Z0-9]{6}/g);
        if (m && m.length) {
            e.preventDefault();
            var code = m[m.length - 1];
            inputCode.value = code;
            btnConnect.disabled = false;
        }
    });

    btnConnect.addEventListener('click', function () {
        var code = inputCode.value.trim().toUpperCase();
        if (!/^[A-Z0-9]{6}$/.test(code)) {
            showToast('Enter the full 6-character code');
            return;
        }
        if (state.conn && state.conn.open) {
            showToast('Already connected');
            return;
        }
        hideError();
        state.retries = 0;
        state.attemptId++;
        btnConnect.disabled = true;
        initJoin(code);
    });

    btnDisconnect.addEventListener('click', function () {
        if (state.sending) { showToast('Cancel the transfer first'); return; }
        var oldConn = state.conn;
        state.conn = null;
        if (oldConn) { try { oldConn.close(); } catch (_) {} }
        if (typeof onPeerGone === 'function') onPeerGone();
        hideBusyUnload();
        if (state.hostMode) initHost(false);
        else { setStatus('Disconnected', 'waiting'); showPanel(panelJoin); }
    });

    btnCancelTransfer.addEventListener('click', function () {
        if (!state.sending) {
            // Receiving side: actually stop (and abort any half-written disk file)
            if (typeof cancelReceiving === 'function' && cancelReceiving()) {
                showToast('Receiving cancelled');
            }
            showPanel(panelConnectedSafe());
            return;
        }
        if (typeof cancelPendingHandshakes === 'function') cancelPendingHandshakes();
        state.sendAbort = true;
        state.queue = [];
        state.sending = false;
        hideBusyUnload();
        showToast('Transfer cancelled');
        showPanel(panelConnectedSafe());
    });

    // Big-file receiving: save straight to disk vs normal (memory) receive
    btnSaveDisk.addEventListener('click', function () {
        if (typeof chooseDiskSave === 'function') chooseDiskSave();
    });

    btnMemoryMode.addEventListener('click', function () {
        if (typeof chooseMemoryReceive === 'function') chooseMemoryReceive(false);
    });

    // Delivery not confirmed -> offer to send the same file again
    btnRetrySend.addEventListener('click', function () {
        if (typeof retrySend === 'function') retrySend();
    });

    // --- file picking / dragging ---
    dropzone.addEventListener('click', function () { fileInput.click(); });
    dropzone.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            fileInput.click();
        }
    });

    fileInput.addEventListener('change', function (e) {
        var files = e.target.files;
        if (files && files.length) enqueueFiles(files);
        fileInput.value = '';
    });

    ['dragenter', 'dragover'].forEach(function (name) {
        dropzone.addEventListener(name, function (e) {
            e.preventDefault();
            e.stopPropagation();
            dropzone.classList.add('dragover');
        });
    });

    ['dragleave', 'dragend'].forEach(function (name) {
        dropzone.addEventListener(name, function (e) {
            e.preventDefault();
            e.stopPropagation();
            dropzone.classList.remove('dragover');
        });
    });

    dropzone.addEventListener('drop', function (e) {
        e.preventDefault();
        e.stopPropagation();
        dropzone.classList.remove('dragover');
        var files = e.dataTransfer && e.dataTransfer.files;
        if (files && files.length) enqueueFiles(files);
    });

    // prevent the browser from navigating when a file is dropped anywhere else
    window.addEventListener('dragover', function (e) {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });

    window.addEventListener('drop', function (e) {
        e.preventDefault();
        var files = e.dataTransfer && e.dataTransfer.files;
        if (files && files.length) enqueueFiles(files);
    });

    btnFixLocal.addEventListener('click', function () {
        btnFixLocal.disabled = true;
        btnFixLocal.textContent = 'Requesting permission...';

        enableLocalDiscovery().then(function (kind) {
            btnFixLocal.textContent = '✅ Permission granted — retry connection';
            showToast(kind === 'audio' ? 'Mic permission granted — retrying' : 'Camera permission granted — retrying');

            // Start a fresh connection attempt after permission is granted.
            cancelPendingAttempt();
            state.retries = 0;
            state.attemptId++;

            if (state.hostMode) {
                // The other device needs to connect again.
                setStatus('Ready — waiting for peer to connect', 'waiting');
                showPanel(panelSender);
                showToast('Now tap Connect again on the other device');
            } else {
                hideLocalHint();
                initJoin(state.targetCode);
            }
            setTimeout(function () {
                btnFixLocal.disabled = false;
                btnFixLocal.textContent = 'Enable direct local link';
            }, 4000);
        }).catch(function (err) {
            btnFixLocal.disabled = false;
            btnFixLocal.textContent = 'Enable direct local link';
            localHintText.innerHTML = 'Permission was not granted (' +
                (err && err.name ? err.name : 'blocked') +
                '). Allow camera/microphone for this site in the browser, then tap the button again.' +
                '<br><br>Alternative: put the two devices on <strong>different</strong> networks ' +
                '(e.g. one on mobile data) — that path works without this fix.';
        });
    });

    btnRetryConn.addEventListener('click', function () {
        hideError();
        btnRetryConn.classList.add('hidden');
        var code = (state.targetCode || inputCode.value || '').trim().toUpperCase();
        if (!/^[A-Z0-9]{6}$/.test(code)) {
            showToast('Go back and enter the code again');
            return;
        }
        state.retries = 0;
        state.attemptId++;
        btnConnect.disabled = true;
        inputCode.value = code;
        showPanel(panelJoin);
        initJoin(code);
    });

    btnSendAnother.addEventListener('click', function () {
        clearPreview();
        showPanel(isConnected() ? panelConnected : panelConnectedSafe());
    });

    // tab visibility: cheap way to keep the UI honest after a background tab
    document.addEventListener('visibilitychange', function () {
        if (!document.hidden) { state.lastUiUpdate = 0; updateCodeExpiry(); }
    });

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initApp);
    } else {
        initApp();
    }
