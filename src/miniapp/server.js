import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveConfig, loadConfig } from '../config.js';
import { readClosedTrades } from '../logger.js';

const here = path.dirname(fileURLToPath(import.meta.url));

// PnL calendar data for a month (dates in Asia/Singapore, the user's timezone).
// Fees are recomputed from the paper-broker model (curve 1% + PumpPortal local
// 0.5% per side) for trades that predate the feesSol field.
function pnlForMonth(monthParam) {
  const tz = 'Asia/Singapore';
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const cfg = loadConfig();
  const feeRate = 0.01 + (cfg.fees?.pumpportal_local_pct_per_trade || 0) / 100;
  const nowLocal = new Date(new Date().toLocaleString('en-US', { timeZone: tz }));
  const [y, m] = monthParam ? monthParam.split('-').map(Number) : [nowLocal.getFullYear(), nowLocal.getMonth() + 1];
  const prefix = `${y}-${String(m).padStart(2, '0')}`;
  const days = {};
  let totalWins = 0;
  for (const t of readClosedTrades()) {
    const d = fmt.format(new Date(t.ts));
    if (!d.startsWith(prefix)) continue;
    const netSol = (t.pnlSol || 0) + (t.sizeSol || 0);
    const fees = t.feesSol != null ? t.feesSol : (t.sizeSol || 0) * feeRate + (netSol / (1 - feeRate)) * feeRate;
    const e = days[d] || (days[d] = { pnl: 0, fees: 0, trades: 0, wins: 0 });
    e.pnl += t.pnlSol || 0; e.fees += fees; e.trades += 1;
    if ((t.pnlSol || 0) > 0) { e.wins += 1; totalWins += 1; }
  }
  for (const d of Object.values(days)) {
    d.pnl = +d.pnl.toFixed(4); d.fees = +d.fees.toFixed(4);
    d.winPct = d.trades ? +(100 * d.wins / d.trades).toFixed(1) : 0;
  }
  const vals = Object.values(days);
  return {
    month: prefix,
    days,
    totalPnl: +vals.reduce((a, d) => a + d.pnl, 0).toFixed(4),
    totalFees: +vals.reduce((a, d) => a + d.fees, 0).toFixed(4),
    totalTrades: vals.reduce((a, d) => a + d.trades, 0),
    winRatePct: vals.reduce((a, d) => a + d.trades, 0) ? +(100 * totalWins / vals.reduce((a, d) => a + d.trades, 0)).toFixed(1) : 0,
    daysTraded: vals.length,
  };
}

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
    } else if (req.url.startsWith('/api/pnl')) {
      const month = new URL(req.url, 'http://x').searchParams.get('month') || null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(pnlForMonth(month)));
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
