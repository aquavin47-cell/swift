import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveConfig } from '../config.js';

const here = path.dirname(fileURLToPath(import.meta.url));

// Mini App backend: serves the dashboard and the state/config API.
// In Telegram this page is opened as a Mini App from the host bot.
export function startMiniApp(getState, port, onStop) {
  const html = fs.readFileSync(path.join(here, 'index.html'), 'utf8');
  const server = http.createServer((req, res) => {
    if (req.url === '/' || req.url.startsWith('/?')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } else if (req.url === '/api/state') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(getState()));
    } else if (req.url === '/api/stop' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, message: 'Bot sedang dihentikan.' }));
      if (onStop) setImmediate(() => onStop());
    } else if (req.url === '/api/config' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        try {
          const patch = JSON.parse(body);
          const cfg = saveConfig(patch);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, config: cfg }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
      });
    } else { res.writeHead(404); res.end(); }
  });
  server.listen(port, () => console.log(`[miniapp] listening on :${port}`));
  return server;
}
