'use strict';
// Camera starts only on request; scanned URLs are parsed, never navigated to.
var scannerPanel = document.getElementById('scanner-panel');
var scannerVideo = document.getElementById('scanner-video');
var scannerStatus = document.getElementById('scanner-status');
var scannerStream = null, scannerFrame = null, scannerSession = 0;
var scannerCanvas = document.createElement('canvas');
var scannerContext = scannerCanvas.getContext('2d', { willReadFrequently: true });
function stopQrScanner() {
    scannerSession++;
    if (scannerFrame !== null) cancelAnimationFrame(scannerFrame);
    scannerFrame = null;
    if (scannerStream) scannerStream.getTracks().forEach(function (track) { track.stop(); });
    scannerStream = null; scannerVideo.srcObject = null;
    scannerPanel.classList.add('hidden');
}
function codeFromQr(value) {
    var text = String(value || '').trim();
    if (/^[A-Z0-9]{6}$/i.test(text)) return text.toUpperCase();
    try {
        var url = new URL(text);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
        var code = (url.searchParams.get('code') || '').toUpperCase();
        return /^[A-Z0-9]{6}$/.test(code) ? code : '';
    } catch (_) { return ''; }
}
function scanFrame(session) {
    if (session !== scannerSession || !scannerStream) return;
    if (scannerVideo.readyState >= 2 && scannerVideo.videoWidth && scannerVideo.videoHeight) {
        scannerCanvas.width = scannerVideo.videoWidth; scannerCanvas.height = scannerVideo.videoHeight;
        scannerContext.drawImage(scannerVideo, 0, 0, scannerCanvas.width, scannerCanvas.height);
        var pixels = scannerContext.getImageData(0, 0, scannerCanvas.width, scannerCanvas.height);
        var result = jsQR(pixels.data, pixels.width, pixels.height, { inversionAttempts: 'dontInvert' });
        if (result) {
            var code = codeFromQr(result.data);
            if (code) {
                stopQrScanner(); inputCode.value = code; btnConnect.disabled = false;
                showToast('Code scanned — connecting'); btnConnect.click(); return;
            }
            scannerStatus.textContent = 'This is not a DropLink pairing QR. Try the QR on the other device.';
        }
    }
    scannerFrame = requestAnimationFrame(function () { scanFrame(session); });
}
document.getElementById('btn-scan-qr').addEventListener('click', function () {
    stopQrScanner(); scannerPanel.classList.remove('hidden');
    if (typeof jsQR !== 'function' || !scannerContext) {
        scannerStatus.textContent = 'QR scanner could not load. Check your internet connection or enter the code manually.'; return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        scannerStatus.textContent = 'Camera unavailable. Open this site over HTTPS or enter the code manually.'; return;
    }
    scannerStatus.textContent = 'Allow camera access to scan the QR code.';
    var session = scannerSession;
    navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false }).then(function (stream) {
        if (session !== scannerSession) { stream.getTracks().forEach(function (track) { track.stop(); }); return; }
        scannerStream = stream; scannerVideo.srcObject = stream;
        scannerStatus.textContent = 'Point your camera at the other device’s DropLink QR code.';
        return scannerVideo.play().then(function () { scanFrame(session); });
    }).catch(function () {
        if (session !== scannerSession) return;
        if (scannerStream) scannerStream.getTracks().forEach(function (track) { track.stop(); });
        scannerStream = null; scannerVideo.srcObject = null;
        scannerStatus.textContent = 'Could not start the camera. Check permission or enter the code manually.';
    });
});
document.getElementById('btn-stop-scanner').addEventListener('click', stopQrScanner);
document.addEventListener('visibilitychange', function () { if (document.hidden) stopQrScanner(); });
window.addEventListener('pagehide', stopQrScanner);
