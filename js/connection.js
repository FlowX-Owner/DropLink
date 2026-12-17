    // ── TURN / relay servers ────────────────────────────────────────────────
    // STUN gets roughly 85% of networks connected directly. The rest —
    // symmetric NAT, mobile data, strict office firewalls — NEED a relay.
    //
    // The old defaults pointed at openrelay.metered.ca, which is dead: as of
    // this build it returns ZERO relay candidates (verified in a browser). So
    // the list below is empty on purpose. Drop your own credentials in and
    // relay support comes back:
    //   • Metered → https://dashboard.metered.ca   (free tier, 500 MB/month)
    //   • Twilio  → https://console.twilio.com     (trial credit)
    //   • coturn  → your own box, ~10 lines of config
    //
    // Example:
    //   { urls: 'turn:global.relay.metered.ca:80', username: 'KEY', credential: 'SECRET' },
    var TURN_SERVERS = [
        // The old demo relay — kept commented so you can restore it in one
        // uncomment if it ever comes back. It currently returns no candidates.
        // { urls: 'turn:openrelay.metered.ca:80?transport=udp', username: 'openrelayproject', credential: 'openrelayproject' },
        // { urls: ['turn:openrelay.metered.ca:80?transport=tcp', 'turn:openrelay.metered.ca:443?transport=tcp'], username: 'openrelayproject', credential: 'openrelayproject' }
    ];

    var ICE_CONFIG = {
        iceServers: [
            // STUN — direct hole punching (the fast path)
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:stun1.l.google.com:19302' },
            { urls: 'stun:stun2.l.google.com:19302' },
            { urls: 'stun:stun3.l.google.com:19302' },
            { urls: 'stun:stun.cloudflare.com:3478' },
            { urls: 'stun:global.stun.twilio.com:3478' }
        ].concat(TURN_SERVERS),
        // Same as the original app that worked for you: gather early so the
        // link comes up quickly.
        iceCandidatePoolSize: 8,
        iceTransportPolicy: 'all'
    };

    function destroyPeer() {
        if (state.peer) {
            var p = state.peer;
            state.peer = null;
            state.peerReady = false;
            try { p.removeAllListeners && p.removeAllListeners(); } catch (_) {}
            try { p.destroy(); } catch (_) {}
        }
        state.peerReady = false;
    }

    function createPeer(id) {
        destroyPeer();
        var peer = id ? new Peer(id, { debug: 0, config: ICE_CONFIG })
                      : new Peer({ debug: 0, config: ICE_CONFIG });
        state.peer = peer;

        peer.on('open', function () {
            state.peerReady = true;
            state.idRetries = 0;
            if (state.hostMode) state.hostEverOpened = true;
            hideError();
            if (state.hostMode && !state.conn) {
                setStatus('Ready — waiting for peer to connect', 'waiting');
            }
        });

        peer.on('disconnected', function () {
            state.peerReady = false;
            // The signalling socket dropped (very common — the PeerJS cloud cuts
            // idle sockets). Debounce so a flapping socket cannot spam reconnects
            // in the middle of an ICE negotiation.
            if (peer.__reconnectTimer) return;
            peer.__reconnectTimer = setTimeout(function () {
                peer.__reconnectTimer = null;
                if (peer && !peer.destroyed && peer.disconnected) {
                    try { peer.reconnect(); } catch (_) {}
                }
            }, 1200);
        });

        peer.on('error', handlePeerError);
        return peer;
    }

    function handlePeerError(err) {
        var type = err && err.type;

        // A stale peer object can emit after we already replaced it — ignore
        if (err && state.peer && err.message && /destroyed/i.test(err.message)) return;

        if (type === 'unavailable-id') {
            if (state.hostMode) {
                if (state.hostEverOpened) {
                    // Our code is already on someone's screen — a reconnect race
                    // with the old session, not a real collision. Keep the code.
                    setTimeout(function () {
                        if (!state.peer || state.peer.destroyed || !state.peer.open) initHost(true);
                    }, 1500);
                    return;
                }
                // genuine collision at first registration: pick a fresh code
                state.idRetries++;
                if (state.idRetries > 5) {
                    setStatus('Could not reserve a code', 'error');
                    showError('The pairing service rejected our code repeatedly. Check your internet connection and reload.');
                    return;
                }
                setTimeout(function () { initHost(false); }, 250 * state.idRetries);
            }
            return;
        }

        if (type === 'peer-unavailable') {
            btnConnect.disabled = false;
            state.retries = CFG.MAX_AUTO_RETRIES;
            cancelPendingAttempt();
            setStatus('Device not found', 'error');
            showError('No device is online with code "' + state.targetCode + '".\n\n• Check the code on the other screen — every character matters.\n• Both devices need an internet connection (the code lookup uses a tiny signalling server).\n• If the other device reloaded, it has a new code.');
            return;
        }

        if (type === 'network' || type === 'server-error' || type === 'socket-error' || type === 'socket-closed') {
            // These are often transient; PeerJS reconnects on its own
            state.peerReady = false;
            return;
        }

        if (type === 'webrtc') return; // handled per-connection

        btnConnect.disabled = false;
        setStatus('Network issue', 'error');
        showError('Network error: ' + (err && (err.message || err.type) || 'unknown'));
    }

    /* ---------------------------------------------------------------------- */
    /* Host (shown code) mode                                                  */
    /* ---------------------------------------------------------------------- */

    // Pairing code is a short-lived locator, not authentication.
    var CODE_LIFETIME_MS = 60000;
    var codeExpiresAt = 0;
    var codeExpiryTicker = null;
    function codeExpired() { return !codeExpiresAt || Date.now() >= codeExpiresAt; }
    function updateCodeExpiry() {
        var label = document.getElementById('code-expiry');
        if (!label || !state.hostMode) return;
        var left = Math.max(0, Math.ceil((codeExpiresAt - Date.now()) / 1000));
        if (left) { label.textContent = 'Code refreshes in ' + left + 's'; return; }
        if (state.conn && state.conn.open) {
            label.textContent = 'Code expired. Your current connection remains active.';
            return;
        }
        if (currentPanel() !== panelSender) { label.textContent = 'Code expired'; return; }
        if (state.conn && !state.conn.open) cancelPendingAttempt();
        initHost(false);
    }
    function startCodeExpiry() {
        if (codeExpiryTicker) clearInterval(codeExpiryTicker);
        codeExpiresAt = Date.now() + CODE_LIFETIME_MS;
        updateCodeExpiry();
        codeExpiryTicker = setInterval(updateCodeExpiry, 1000);
    }
    function revokePairingCode() {
        if (state.conn && state.conn.open) { showToast('Disconnect to create a new code'); return; }
        if (state.conn) cancelPendingAttempt();
        initHost(false);
    }

    function initHost(keepCode) {
        if (state.conn && state.conn.open) {
            showPanel(panelConnected);
            showToast('Disconnect first to change roles');
            return;
        }
        state.hostMode = true;
        if (!keepCode || !state.myCode || codeExpired()) {
            var oldCode = state.myCode;
            do { state.myCode = generateCode(); } while (state.myCode === oldCode);
            state.hostEverOpened = false;
            startCodeExpiry();
        }
        displayCode.textContent = state.myCode;
        setStatus('Registering pairing code...', 'waiting');
        showPanel(panelSender);
        renderQRCode(state.myCode);

        createPeer(CFG.PEER_PREFIX + state.myCode);

        state.peer.on('connection', function (conn) {
            if (codeExpired()) { try { conn.close(); } catch (_) {} return; }
            // If we are already talking to someone, reject the duplicate instead
            // of closing the WORKING connection (a joiner that retries opens a
            // second connection — killing the first was making both sides flap).
            if (state.conn && state.conn !== conn && state.conn.open) {
                try { conn.close(); } catch (_) {}
                return;
            }
            attachConnection(conn);
        });
    }

    /* ---------------------------------------------------------------------- */
    /* Join mode                                                               */
    /* ---------------------------------------------------------------------- */

    function initJoin(targetCode) {
        state.hostMode = false;
        state.targetCode = targetCode;
        hideError();
        setStatus('Connecting to ' + targetCode + '...', 'waiting');
        btnConnect.disabled = true;

        var attempt = state.attemptId;

        var connect = function () {
            if (attempt !== state.attemptId) return;
            if (!state.peer || state.peer.destroyed) return;

            var conn = state.peer.connect(CFG.PEER_PREFIX + targetCode, {
                reliable: true,
                serialization: 'raw'   // raw = ArrayBuffers pass through untouched
            });
            attachConnection(conn);
        };

        if (state.peer && !state.peer.destroyed && state.peerReady) {
            connect();
        } else {
            // Reuse an existing instance when possible; otherwise make one
            if (!state.peer || state.peer.destroyed) createPeer(null);
            if (state.peerReady) connect();
            else state.peer.once('open', connect);
        }
    }

    /* ---------------------------------------------------------------------- */
    /* Connection wiring                                                       */
    /* ---------------------------------------------------------------------- */

    // Optional user-initiated permission may help local discovery in some
    // browser/network combinations. Stop all tracks immediately; do not record.
    function enableLocalDiscovery() {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            return Promise.reject(new Error('This browser is not on a secure (https) origin, so permission cannot be requested.'));
        }
        var stop = function (stream) {
            if (stream && stream.getTracks) stream.getTracks().forEach(function (t) { t.stop(); });
        };
        return navigator.mediaDevices.getUserMedia({ audio: true })
            .then(function (stream) { stop(stream); return 'audio'; })
            .catch(function (firstErr) {
                // No microphone (or audio denied) — try the camera instead
                return navigator.mediaDevices.getUserMedia({ video: true })
                    .then(function (stream) { stop(stream); return 'video'; })
                    .catch(function () { throw firstErr; });
            });
    }

    // Matching public addresses are a hint, not proof of a shared LAN.
    function isSameNetwork(probe) {
        return !!(probe && probe.localSrflx && probe.remoteSrflx && probe.localSrflx === probe.remoteSrflx);
    }

    function showLocalHint(sameNet) {
        var title = localHint.querySelector('.local-hint-title');
        title.textContent = sameNet
            ? '📶 Having trouble connecting on the same network?'
            : '📶 Having trouble on a hotspot or Wi-Fi?';
        localHintText.textContent = 'If both devices are on the same hotspot or Wi-Fi, ' +
            'this option may help, but it is not guaranteed. It asks for microphone or camera ' +
            'permission only when you click the button. The app immediately stops the stream ' +
            'and does not record audio or video. After permission, retry the connection.';
        btnFixLocal.textContent = 'Enable direct local link';
        localHint.classList.remove('hidden');
    }

    function hideLocalHint() {
        localHint.classList.add('hidden');
    }

    // Records what ICE actually achieved so a failure can explain itself.
    function makeIceProbe(pc) {
        var probe = { local: {}, remote: {}, errors: [], seenL: {}, seenR: {} };
        try {
            pc.addEventListener('icecandidate', function (e) {
                var c = e.candidate;
                if (!c || !c.type) return;
                probe.local[c.type] = (probe.local[c.type] || 0) + 1;
                // Chrome/Safari hide LAN addresses behind "<uuid>.local" unless
                // the origin has camera/microphone permission.
                if (c.type === 'host' && /\.local$/i.test(c.address || '')) probe.mdns = true;
                if (c.type === 'srflx' && c.address) probe.localSrflx = c.address;
            });
            pc.addEventListener('icecandidateerror', function (e) {
                if (probe.errors.length < 3) {
                    probe.errors.push((e.url || 'stun/turn').replace(/^(stuns?|turns?):/, '') + ' [' + e.errorCode + ']');
                }
            });
        } catch (_) {}

        probe.refresh = function () {
            if (!pc.getStats) return Promise.resolve(probe);
            return pc.getStats().then(function (stats) {
                stats.forEach(function (r) {
                    if (r.type === 'local-candidate' && !probe.seenL[r.id]) {
                        probe.seenL[r.id] = 1;
                        probe.local[r.candidateType] = (probe.local[r.candidateType] || 0) + 1;
                    }
                    if (r.type === 'local-candidate' && r.candidateType === 'srflx' && r.address) probe.localSrflx = r.address;
                    if (r.type === 'remote-candidate' && r.candidateType === 'srflx' && r.address) probe.remoteSrflx = r.address;
                    if (r.type === 'remote-candidate' && !probe.seenR[r.id]) {
                        probe.seenR[r.id] = 1;
                        probe.remote[r.candidateType] = (probe.remote[r.candidateType] || 0) + 1;
                    }
                });
                return probe;
            }).catch(function () { return probe; });
        };

        probe.summary = function () {
            function t(o, k) { return o[k] || 0; }
            return 'ours: host ' + t(probe.local, 'host') + ', srflx ' + t(probe.local, 'srflx') +
                   ', relay ' + t(probe.local, 'relay') +
                   '  •  from peer: host ' + t(probe.remote, 'host') + ', srflx ' + t(probe.remote, 'srflx') +
                   ', relay ' + t(probe.remote, 'relay') +
                   (probe.errors.length ? '  •  gather errors: ' + probe.errors.join(', ') : '');
        };

        return probe;
    }

    function attachConnection(conn) {
        state.conn = conn;
        state.route = null;
        var attempt = state.attemptId;
        var settled = false;
        var probe = null;
        var everFailed = false;
        var recovering = false;

        // One place that deals with "this attempt is not going to make it".
        // Instead of leaving the user staring at "Negotiating...", we start a
        // completely fresh negotiation — a first attempt that stalls or gets
        // aborted by PeerJS very often succeeds on the second try.
        function recover(reason) {
            if (settled || recovering) return;
            if (state.abortedAttempt === attempt) { settled = true; return; }
            settled = true;
            recovering = true;
            clearConnectionTimers();
            if (state.conn === conn) state.conn = null;
            try { conn.close(); } catch (_) {}

            // The host never gives up; it drops the dead attempt and keeps hosting.
            if (state.hostMode) {
                setStatus('Ready — waiting for peer to connect', 'waiting');
                return;
            }

            if (state.retries < CFG.MAX_AUTO_RETRIES) {
                state.retries++;
                sayStatus('Reconnecting... attempt ' + (state.retries + 1) + ' of ' + (CFG.MAX_AUTO_RETRIES + 1), 'waiting');
                setTimeout(function () {
                    if (attempt === state.attemptId) initJoin(state.targetCode);
                }, 700 * state.retries);
            } else {
                var finish = function (p) { onConnectionFailed(reason || 'The link could not be established.', p); };
                if (probe) probe.refresh().then(finish); else finish(null);
            }
        }

        var peerLabel = (conn.peer || '').replace(CFG.PEER_PREFIX, '');
        connectedPeerCode.textContent = peerLabel || 'peer';

        var startedAt = performance.now();
        var baseStatus = 'Negotiating P2P link...';

        function sayStatus(text, kind) {
            baseStatus = text;
            setStatus(text, kind);
        }

        function clearConnectionTimers() {
            if (state.connTimer) { clearTimeout(state.connTimer); state.connTimer = null; }
            if (state.iceTimer) { clearInterval(state.iceTimer); state.iceTimer = null; }
            if (state.tickTimer) { clearInterval(state.tickTimer); state.tickTimer = null; }
            if (state.stallTimer) { clearTimeout(state.stallTimer); state.stallTimer = null; }
            if (state.hintTimer) { clearTimeout(state.hintTimer); state.hintTimer = null; }
        }

        // A frozen "Negotiating..." is indistinguishable from a hung app. Show
        // the elapsed seconds so the user can see it is still working.
        state.tickTimer = setInterval(function () {
            if (settled || conn.open) return;
            var secs = Math.round((performance.now() - startedAt) / 1000);
            setStatus(baseStatus.replace(/ \(\d+s\)$/, '') + ' (' + secs + 's)', 'waiting');
        }, 1000);

        // Watch the underlying RTCPeerConnection's ICE state.
        function watchIce() {
            var pc = conn.peerConnection;
            if (!pc || pc.__droplinkWatched) return;
            pc.__droplinkWatched = true;
            if (state.iceTimer) { clearInterval(state.iceTimer); state.iceTimer = null; }
            probe = makeIceProbe(pc);

            pc.addEventListener('iceconnectionstatechange', function () {
                var ice = pc.iceConnectionState;
                if (conn.open) return;

                if (ice === 'checking') {
                    sayStatus('Negotiating P2P link...', 'waiting');
                } else if (ice === 'connected' || ice === 'completed') {
                    sayStatus('Connected — finalising', 'connected');
                } else if (ice === 'failed' || ice === 'disconnected') {
                    // *** This is where the old build destroyed your connection ***
                    // ICE flips to 'failed' routinely on real networks — a slow
                    // STUN reply, a TURN allocation that times out, a Wi-Fi blip —
                    // and then RECOVERS a second later. Closing the peer here (as
                    // v2 first did) makes a recoverable hiccup fatal. So we never
                    // tear down. We nudge ICE to restart and keep waiting; the
                    // outer timer is the only thing that can give up.
                    if (!everFailed) {
                        everFailed = true;
                        sayStatus('Network path struggling — still trying...', 'waiting');
                    }
                    try { if (pc.restartIce) pc.restartIce(); } catch (_) {}
                }
            });
        }
        watchIce();

        // The underlying pc may not exist yet on the answering side
        state.iceTimer = setInterval(watchIce, 400);

        // Fast bail-out: if after 10s the other side has not sent us a single
        // network candidate, this attempt is never going to work. Waiting the
        // full timeout just makes the app look frozen.
        state.stallTimer = setTimeout(function () {
            if (settled || conn.open) return;
            var r = probe && probe.remote;
            var gotNothing = !r || (!r.host && !r.srflx && !r.relay);
            if (gotNothing) {
                recover('We never received any network details from the other device.');
                return;
            }
            // Candidates arrived but nothing pairs up: classic same-LAN case.
            if (probe) {
                probe.refresh().then(function (p) {
                    if (settled || conn.open) return;
                    if (isSameNetwork(p) || (p && p.mdns)) showLocalHint(isSameNetwork(p));
                });
            }
        }, CFG.STALL_CHECK);

        state.hintTimer = setTimeout(function () {
            if (settled || conn.open) return;
            if (probe) {
                probe.refresh().then(function (p) {
                    if (settled || conn.open) return;
                    if (isSameNetwork(p) || (p && p.mdns)) showLocalHint(isSameNetwork(p));
                });
            }
        }, 6000);

        state.connTimer = setTimeout(function () {
            if (settled || conn.open || attempt !== state.attemptId) return;
            recover('The link did not come up in time.');
        }, CFG.CONNECT_TIMEOUT);

        conn.on('open', function () {
            if (settled) return;
            if (state.hostMode && codeExpired()) {
                settled = true; clearConnectionTimers();
                if (state.conn === conn) state.conn = null;
                try { conn.close(); } catch (_) {}
                initHost(false); return;
            }
            settled = true;
            clearConnectionTimers();
            state.retries = 0;
            hideError();
            hideLocalHint();
            btnConnect.disabled = false;
            btnRetryConn.classList.add('hidden');

            try { conn.dataChannel.binaryType = 'arraybuffer'; } catch (_) {}
            try { conn.dataChannel.bufferedAmountLowThreshold = CFG.LOW_WATER; } catch (_) {}

            resetSharedText();
            showPanel(panelConnected);
            setStatus('Connected to peer', 'connected');
            showToast('Devices paired');

            detectRoute(conn).then(function (route) {
                if (state.conn !== conn) return;
                state.route = route;
                if (route && route.type === 'relay') {
                    setStatus('Connected — relay mode active', 'connected');
                    showToast('Relay mode: reliable but slower than direct');
                } else {
                    setStatus(describeRoute(route) + ' — ready to send', 'connected');
                }
            });
        });

        conn.on('data', handleIncomingData);

        conn.on('close', function () {
            if (!settled) {
                // closed before it ever opened = failed attempt
                recover('The other device dropped the connection attempt.');
                return;
            }
            clearConnectionTimers();
            if (state.conn !== conn) return; // superseded by a newer connection
            state.conn = null;
            state.sendAbort = true;
            state.sending = false;
            state.queue = [];
            hideBusyUnload();
            if (typeof onPeerGone === 'function') onPeerGone();

            if (state.incoming && !state.incoming.done) {
                state.incoming = null;
                showError('The transfer was interrupted — the other device disconnected.');
            }

            setStatus('Peer disconnected', 'error');
            btnConnect.disabled = false;
            clearPreview();
            if (state.hostMode) initHost(false);
            else showPanel(panelJoin);
        });

        conn.on('error', function (err) {
            var what = (err && (err.type || err.message)) || 'unknown';
            // PeerJS emits 'negotiation-failed' and tears the link down itself
            // when ICE reports failure. That is recoverable — try again fresh.
            if (!settled) {
                recover('Connection error: ' + what);
                return;
            }
            clearConnectionTimers();
            if (state.conn !== conn) return;
            showError('Connection error: ' + what);
            btnConnect.disabled = false;
        });
    }

    // Kill the in-flight attempt's timers/connection without retrying and
    // without touching the UI (used when we already know it can never work,
    // e.g. the pairing code does not exist).
    function cancelPendingAttempt() {
        state.abortedAttempt = state.attemptId;
        if (state.connTimer) { clearTimeout(state.connTimer); state.connTimer = null; }
        if (state.iceTimer) { clearInterval(state.iceTimer); state.iceTimer = null; }
        if (state.tickTimer) { clearInterval(state.tickTimer); state.tickTimer = null; }
        if (state.stallTimer) { clearTimeout(state.stallTimer); state.stallTimer = null; }
        if (state.conn && !state.conn.open) {
            var dead = state.conn;
            state.conn = null;
            try { dead.close(); } catch (_) {}
        }
    }

    function onConnectionFailed(reason, probe) {
        clearTimeout(state.connTimer);
        state.connTimer = null;
        if (state.iceTimer) { clearInterval(state.iceTimer); state.iceTimer = null; }
        state.sendAbort = true;
        state.sending = false;
        state.queue = [];
        hideBusyUnload();
        if (typeof onPeerGone === 'function') onPeerGone();

        try { if (state.conn) state.conn.close(); } catch (_) {}
        state.conn = null;
        btnConnect.disabled = false;

        var lines = ['⚠️ Could not establish a direct P2P link.', '', reason];

        if (probe) {
            var own = probe.local, peer = probe.remote;
            var noStun = !own.srflx && !own.host && !own.relay;
            var noPeer = !peer.host && !peer.srflx && !peer.relay;
            var noRelay = !own.relay && !peer.relay;

            if (probe.mdns || isSameNetwork(probe)) {
                lines.push('', '📶 If both devices use the same Wi-Fi or hotspot, you can try "Enable direct local link" below. It may help, but it is not guaranteed.');
            }

            if (noStun) {
                lines.push('', '📡 No network candidates at all — your browser could not reach any STUN server. A firewall is blocking outbound UDP.');
            } else if (noPeer) {
                lines.push('', '📡 We found our own network path, but nothing arrived from the other device — the pairing server could not relay the connection details.');
            } else if (noRelay) {
                lines.push('', '📡 Both sides found addresses, but no relay (TURN) path exists. This network type needs one — most likely you are on mobile data, a hotspot, or a strict office firewall.');
                lines.push('Add your own TURN credentials to TURN_SERVERS near the top of the script (Metered has a free tier). The old public relay this app used is dead.');
            }

            lines.push('', '🔎 Diagnostics — ' + probe.summary());
        }

        lines.push('', '✅ Things that usually fix it:',
                   '• Try another Wi-Fi network or put the devices on different networks',
                   '• Turn off any VPN on both devices',
                   '• Disable "private DNS / DNS-over-HTTPS" or ad-blockers that filter WebRTC',
                   '• Try Chrome on both devices, reload both pages, pair again',
                   '• Or tap "Show my code instead" and swap who connects to whom');

        showLocalHint(isSameNetwork(probe));
        setStatus('Connection failed', 'error');
        showError(lines.join('\n'));
        btnRetryConn.classList.remove('hidden');
        showPanel(state.hostMode ? panelSender : panelJoin);
    }

    /* ---------------------------------------------------------------------- */
    /* QR                                                                      */
    /* ---------------------------------------------------------------------- */

    function renderQRCode(code) {
        var box = $('qr-canvas-box');
        box.innerHTML = '';

        if (typeof QRCode === 'undefined') {
            var fallback = document.createElement('div');
            fallback.style.fontSize = '0.78rem';
            fallback.style.color = '#64748b';
            fallback.style.padding = '10px';
            fallback.style.lineHeight = '1.5';
            fallback.textContent = 'QR unavailable offline — copy the link instead: ' + shareUrlFor(code);
            box.appendChild(fallback);
            return;
        }

        try {
            new QRCode(box, {
                text: shareUrlFor(code),
                width: 190,
                height: 190,
                colorDark: '#1e1b4b',
                colorLight: '#ffffff',
                correctLevel: QRCode.CorrectLevel.M
            });
        } catch (e) {
            console.error('QR render failed', e);
        }
    }

    /* ---------------------------------------------------------------------- */
    /* Sending                                                                 */
    /* ---------------------------------------------------------------------- */

