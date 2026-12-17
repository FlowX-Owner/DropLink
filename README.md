# DropLink project

- `index.html`: page structure and script loading order
- `style.css`: page styling
- `js/core.js`: configuration, shared state, DOM references, utilities and progress helpers
- `js/connection.js`: PeerJS connection, network diagnostics and QR code
- `js/transfer.js`: file queue, sending, receiving and download handling
- `js/app.js`: initialization and UI event handlers

These are classic browser scripts with shared global state, not independent ES modules. Their load order in index.html matters. This first split preserves existing behavior; a deeper modular rewrite can come later.

Deploy the entire folder (including js/) to Netlify. The page needs internet access for the PeerJS and QRCode.js CDN scripts, signaling and STUN. Test on HTTPS with two devices. Run locally using `python -m http.server` from this directory. `localhost` on a phone refers to the phone itself, not the laptop.
