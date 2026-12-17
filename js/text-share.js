'use strict';
// Plain text travels over the same PeerJS data channel as file messages.
// Clipboard read/write is only attempted after an explicit button click.
var textInput = document.getElementById('text-to-send');
var receivedTextBox = document.getElementById('received-text-box');
var receivedTextContent = document.getElementById('received-text-content');
var MAX_TEXT_MESSAGE_BYTES = 12 * 1024;

function resetSharedText() {
    textInput.value = '';
    receivedTextContent.textContent = '';
    receivedTextBox.classList.add('hidden');
}
function receiveSharedText(msg) {
    if (typeof msg.text !== 'string' || !msg.text || new TextEncoder().encode(JSON.stringify(msg)).length > MAX_TEXT_MESSAGE_BYTES) return;
    receivedTextContent.textContent = msg.text;
    receivedTextBox.classList.remove('hidden');
    showToast('Text received — open the connected screen to copy');
}
document.getElementById('btn-send-text').addEventListener('click', function () {
    var text = textInput.value;
    if (!text.trim()) { showToast('Type or paste some text first'); return; }
    if (!isConnected()) { showToast('Connect to a device first'); return; }
    var message = JSON.stringify({ t: 'text', text: text });
    if (new TextEncoder().encode(message).length > MAX_TEXT_MESSAGE_BYTES) {
        showToast('Text is too long — maximum is 12 KB'); return;
    }
    try {
        state.conn.send(message);
        textInput.value = '';
        showToast('Text sent');
    } catch (_) { showToast('Could not send text. Please try again.'); }
});
document.getElementById('btn-paste-text').addEventListener('click', function () {
    if (!navigator.clipboard || !navigator.clipboard.readText) {
        textInput.focus();
        showToast('Clipboard access unavailable — paste into the box manually');
        return;
    }
    navigator.clipboard.readText().then(function (text) {
        textInput.value = text;
        textInput.focus();
    }).catch(function () {
        textInput.focus();
        showToast('Clipboard access blocked — paste into the box manually');
    });
});
document.getElementById('btn-copy-received').addEventListener('click', function () {
    var text = receivedTextContent.textContent;
    if (!text) return;
    copyText(text).then(function () { showToast('Copied to clipboard'); })
        .catch(function () { showToast('Copy failed — select the text and copy manually'); });
});
