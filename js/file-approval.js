'use strict';
// One approval per file. Never start file data before an explicit acceptance.
var offerOverlay = document.getElementById('file-offer-overlay');
var offerName = document.getElementById('file-offer-name');
var offerSize = document.getElementById('file-offer-size');
var incomingOffer = null, approvedOffer = null, outgoingOffer = null;
var OFFER_TIMEOUT = 60000;
function sendOfferControl(message) {
    if (!isConnected()) return false;
    try { state.conn.send(JSON.stringify(message)); return true; } catch (_) { return false; }
}
function requestFileApproval(file, id) {
    return new Promise(function (resolve) {
        var timer = setTimeout(function () {
            if (!outgoingOffer || outgoingOffer.id !== id) return;
            sendOfferControl({ t:'file-offer-cancel', id:id });
            outgoingOffer = null;
            resolve({ accepted:false, reason:'No response. Make sure both devices use the latest DropLink and try again.' });
        }, OFFER_TIMEOUT);
        outgoingOffer = { id:id, resolve:resolve, timer:timer };
        if (!sendOfferControl({ t:'file-offer', id:id, name:file.name, size:file.size })) {
            clearTimeout(timer); outgoingOffer = null;
            resolve({ accepted:false, reason:'Could not send the file request. Check the connection.' });
        }
    });
}
function onFileOffer(msg) {
    if (typeof msg.id !== 'string' || !msg.id || msg.id.length > 100 || typeof msg.name !== 'string' || !msg.name || msg.name.length > 1024 || !Number.isSafeInteger(msg.size) || msg.size < 0) return;
    if (incomingOffer || approvedOffer || state.sending || state.incoming) {
        sendOfferControl({ t:'file-offer-response', id:msg.id, accepted:false, reason:'busy' }); return;
    }
    incomingOffer = { id:msg.id, name:msg.name, size:msg.size };
    offerName.textContent = msg.name;
    offerSize.textContent = formatBytes(msg.size);
    offerOverlay.classList.remove('hidden');
    document.getElementById('file-offer-accept').focus();
    incomingOffer.timer = setTimeout(function () {
        if (incomingOffer && incomingOffer.id === msg.id) {
            sendOfferControl({ t:'file-offer-response', id:msg.id, accepted:false, reason:'timeout' });
            incomingOffer = null; offerOverlay.classList.add('hidden');
            showToast('File request expired');
        }
    }, OFFER_TIMEOUT);
}
function respondToOffer(accepted) {
    var offer = incomingOffer;
    if (!offer) return;
    clearTimeout(offer.timer); incomingOffer = null; offerOverlay.classList.add('hidden');
    if (accepted) {
        approvedOffer = { id:offer.id, name:offer.name, size:offer.size };
        approvedOffer.timer = setTimeout(function () { approvedOffer = null; }, OFFER_TIMEOUT);
    }
    if (!sendOfferControl({ t:'file-offer-response', id:offer.id, accepted:accepted })) {
        if (approvedOffer) clearTimeout(approvedOffer.timer);
        approvedOffer = null; showToast('Connection lost'); return;
    }
    showToast(accepted ? 'File accepted — waiting for transfer' : 'File declined');
}
function consumeFileApproval(msg) {
    if (!approvedOffer || approvedOffer.id !== msg.id || approvedOffer.name !== msg.name || approvedOffer.size !== msg.size) return false;
    clearTimeout(approvedOffer.timer); approvedOffer = null; return true;
}
function onFileOfferResponse(msg) {
    if (!outgoingOffer || msg.id !== outgoingOffer.id || typeof msg.accepted !== 'boolean') return;
    var pending = outgoingOffer; outgoingOffer = null; clearTimeout(pending.timer);
    var reason = msg.reason === 'busy' ? 'The other device is busy. Try again after the current transfer.' :
        msg.reason === 'timeout' ? 'The file request expired. Please try again.' : 'The other device declined the file.';
    pending.resolve({ accepted:msg.accepted, reason:reason });
}
function onFileOfferCancel(msg) {
    if (incomingOffer && msg.id === incomingOffer.id) {
        clearTimeout(incomingOffer.timer); incomingOffer = null; offerOverlay.classList.add('hidden');
        showToast('File request cancelled');
    }
    if (approvedOffer && msg.id === approvedOffer.id) { clearTimeout(approvedOffer.timer); approvedOffer = null; }
}
function cancelFileApprovals(notify) {
    if (outgoingOffer) {
        var pending = outgoingOffer; outgoingOffer = null; clearTimeout(pending.timer);
        if (notify) sendOfferControl({ t:'file-offer-cancel', id:pending.id });
        pending.resolve({ accepted:false, reason:'File request cancelled.' });
    }
    if (incomingOffer) { clearTimeout(incomingOffer.timer); incomingOffer = null; }
    if (approvedOffer) { clearTimeout(approvedOffer.timer); approvedOffer = null; }
    offerOverlay.classList.add('hidden');
}
document.getElementById('file-offer-accept').addEventListener('click', function () { respondToOffer(true); });
document.getElementById('file-offer-decline').addEventListener('click', function () { respondToOffer(false); });
