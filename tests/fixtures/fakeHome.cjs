'use strict';
/* global require, module, Buffer */
/* eslint-disable @typescript-eslint/no-require-imports -- a CommonJS fixture, loaded with createRequire */
/**
 * (A copy of portal/screenshot/test/fake_home.js in Vortitron/VomeHome.)
 * A pretend Home Assistant for the renderer's tests: just enough frontend
 * to sign in from localStorage, talk over /api/websocket and draw a view
 * with a camera picture, a picture from another site and two redirects.
 * It records every request and WebSocket message it receives.
 */
const http = require('http');
const crypto = require('crypto');

function wsAccept(key) {
	return crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
}

function wsFrame(text) {
	const payload = Buffer.from(text, 'utf8');
	let header;
	if (payload.length < 126) {
		header = Buffer.from([0x81, payload.length]);
	} else {
		header = Buffer.alloc(4);
		header[0] = 0x81;
		header[1] = 126;
		header.writeUInt16BE(payload.length, 2);
	}
	return Buffer.concat([header, payload]);
}

function wsParse(buffer) {
	const messages = [];
	let offset = 0;
	while (offset + 2 <= buffer.length) {
		const opcode = buffer[offset] & 0x0f;
		let len = buffer[offset + 1] & 0x7f;
		let pos = offset + 2;
		if (len === 126) {
			len = buffer.readUInt16BE(pos);
			pos += 2;
		}
		const mask = buffer.slice(pos, pos + 4);
		pos += 4;
		if (pos + len > buffer.length) break;
		const data = Buffer.alloc(len);
		for (let i = 0; i < len; i += 1) data[i] = buffer[pos + i] ^ mask[i % 4];
		if (opcode === 1) messages.push(data.toString('utf8'));
		offset = pos + len;
	}
	return { messages, rest: buffer.slice(offset) };
}

const PAGE = (otherOrigin) => `<!doctype html><html><head><title>Home</title></head><body>
<home-assistant></home-assistant>
<script>
(function () {
  var raw = localStorage.getItem('hassTokens');
  var tokens = raw ? JSON.parse(raw) : null;
  if (!tokens || tokens.hassUrl !== location.origin || tokens.access_token === 'expired') { location.href = '/auth/authorize?client_id=x'; return; }
  var sock = new WebSocket(location.origin.replace('http', 'ws') + '/api/websocket');
  sock.onmessage = function (ev) {
    var msg = JSON.parse(ev.data);
    if (msg.type === 'auth_required') sock.send(JSON.stringify({type: 'auth', access_token: tokens.access_token}));
    if (msg.type === 'auth_ok') {
      sock.send(JSON.stringify({id: 1, type: 'camera/stream', entity_id: 'camera.door'}));
      sock.send(JSON.stringify({id: 2, type: 'get_states'}));
    }
    if (msg.id === 2) draw();
    if (msg.id === 1) window.__cameraReply = msg;
  };
  function draw() {
    var host = document.querySelector('home-assistant');
    var root = host.attachShadow({mode: 'open'});
    if (location.pathname.indexOf('/slow') === 0) return;
    if (location.pathname.indexOf('/missing') === 0) { root.innerHTML = '<hass-error-screen>Unable to load dashboard</hass-error-screen>'; return; }
    var view = document.createElement('hui-view');
    view.attachShadow({mode: 'open'}).innerHTML =
      '<div style="width:300px;height:200px;background:#2a6">cards</div>' +
      '<img src="/api/camera_proxy/camera.door?token=t">' +
      '<img src="/api//camera_proxy/camera.side">' +
      '<img src="/api/image_proxy/image.doorbell">' +
      '<img src="${otherOrigin}/leak.png">' +
      '<img src="/redir-out">' +
      '<img src="/redir-cam">' +
      '<img src="/local/ok.png">' +
      '<hui-error-card>Custom element does not exist: fancy-card</hui-error-card>';
    root.appendChild(view);
    var ws2 = new WebSocket('${otherOrigin.replace('http', 'ws')}/sneaky');
  }
})();
</script></body></html>`;

function start() {
	const seen = { paths: [], ws: [], other: [] };
	const other = http.createServer((req, res) => {
		seen.other.push(req.url);
		res.end('nope');
	});
	const home = http.createServer((req, res) => {
		seen.paths.push(req.url);
		const otherOrigin = `http://127.0.0.1:${other.address().port}`;
		if (req.url === '/redir-out') {
			res.writeHead(302, { Location: `${otherOrigin}/via-redirect` });
			res.end();
			return;
		}
		if (req.url === '/redir-cam') {
			res.writeHead(302, { Location: '/api/camera_proxy/camera.back' });
			res.end();
			return;
		}
		if (req.url.startsWith('/api/') || req.url.startsWith('/local/')) {
			res.writeHead(200, { 'Content-Type': 'image/gif' });
			res.end(Buffer.from('R0lGODlhAQABAAAAACw=', 'base64'));
			return;
		}
		if (req.url.startsWith('/auth/authorize')) {
			res.writeHead(200, { 'Content-Type': 'text/html' });
			res.end('<!doctype html><ha-authorize>Log in</ha-authorize>');
			return;
		}
		res.writeHead(200, { 'Content-Type': 'text/html' });
		res.end(PAGE(otherOrigin));
	});
	home.on('upgrade', (req, socket) => {
		socket.write([
			'HTTP/1.1 101 Switching Protocols',
			'Upgrade: websocket',
			'Connection: Upgrade',
			`Sec-WebSocket-Accept: ${wsAccept(req.headers['sec-websocket-key'])}`,
			'', '',
		].join('\r\n'));
		socket.write(wsFrame(JSON.stringify({ type: 'auth_required' })));
		let buffered = Buffer.alloc(0);
		socket.on('data', (chunk) => {
			const parsed = wsParse(Buffer.concat([buffered, chunk]));
			buffered = parsed.rest;
			for (const text of parsed.messages) {
				const msg = JSON.parse(text);
				seen.ws.push(msg);
				if (msg.type === 'auth') socket.write(wsFrame(JSON.stringify({ type: 'auth_ok' })));
				if (msg.id) socket.write(wsFrame(JSON.stringify({ id: msg.id, type: 'result', success: true, result: [] })));
			}
		});
		socket.on('error', () => {});
	});
	other.on('upgrade', (req, socket) => {
		seen.other.push(`ws:${req.url}`);
		socket.destroy();
	});
	return new Promise((resolve) => {
		other.listen(0, '127.0.0.1', () => home.listen(0, '127.0.0.1', () => resolve({
			seen,
			origin: `http://127.0.0.1:${home.address().port}`,
			close: () => {
				home.closeAllConnections();
				other.closeAllConnections();
				home.close();
				other.close();
			},
		})));
	});
}

module.exports = { start };
