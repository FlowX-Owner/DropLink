'use strict';
// History is intentionally limited to two messages and kept in memory only.
var textInput = document.getElementById('text-to-send');
var textHistoryBox = document.getElementById('text-history');
var textHistoryList = document.getElementById('text-history-list');
var recentTexts = [];
var MAX_TEXT_MESSAGE_BYTES = 12 * 1024;

function renderTextHistory() {
    textHistoryList.textContent = '';
    textHistoryBox.classList.toggle('hidden', recentTexts.length === 0);
    recentTexts.forEach(function (entry) {
        var row = document.createElement('div');
        row.className = 'text-history-item';
        var top = document.createElement('div');
        top.className = 'received-text-top';
        var label = document.createElement('span');
        label.textContent = entry.direction;
        var button = document.createElement('button');
        button.type = 'button'; button.className = 'btn-sm'; button.textContent = 'Copy text';
        button.addEventListener('click', function () {
            copyText(entry.text).then(function () { showToast('Copied to clipboard'); })
                .catch(function () { showToast('Copy failed — select the text and copy manually'); });
        });
        var content = document.createElement('div');
        content.className = 'received-text-content';
        content.textContent = entry.text;
        top.appendChild(label); top.appendChild(button);
        row.appendChild(top); row.appendChild(content); textHistoryList.appendChild(row);
    });
}
function rememberText(direction, text) {
    recentTexts.unshift({ direction: direction, text: text });
    recentTexts = recentTexts.slice(0, 2);
    renderTextHistory();
}
function resetSharedText() {
    textInput.value = '';
    recentTexts = [];
    renderTextHistory();
}
function receiveSharedText(msg) {
    if (typeof msg.text !== 'string' || !msg.text || new TextEncoder().encode(JSON.stringify(msg)).length > MAX_TEXT_MESSAGE_BYTES) return;
    rememberText('RECEIVED', msg.text);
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
        rememberText('SENT', text);
        textInput.value = '';
        showToast('Text sent');
    } catch (_) { showToast('Could not send text. Please try again.'); }
});
document.getElementById('btn-paste-text').addEventListener('click', function () {
    if (!navigator.clipboard || !navigator.clipboard.readText) {
        textInput.focus(); showToast('Clipboard access unavailable — paste into the box manually'); return;
    }
    navigator.clipboard.readText().then(function (text) { textInput.value = text; textInput.focus(); })
        .catch(function () { textInput.focus(); showToast('Clipboard access blocked — paste into the box manually'); });
});
