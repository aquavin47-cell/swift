import 'dotenv/config';
import { loadConfig } from './config.js';
import { PumpPortalFeed, TokenRegistry } from './data.js';
import { MockFeed } from './mock.js';
import { evaluateEntry, activityOk, evaluateExit, priceFromMc, liquidityDrain } from './strategy.js';
import { PaperBroker, LiveBroker } from './execution.js';
import { RiskManager } from './risk.js';
import { logEvent, logClosedTrade, readClosedTrades } from './logger.js';
import { notify } from './notify.js';
import { LearningAgent } from './agent.js';
import { startMiniApp } from './miniapp/server.js';
import { JupiterTrending } from './jupiter.js';
import { CharonSignalFeed } from './charon.js';

const DEMO = process.env.SWIFT_DEMO === '1';
let cfg = loadConfig();
if (DEMO) cfg.exit.time_stop_sec = Math.min(cfg.exit.time_stop_sec, 30);

const feed = DEMO ? new MockFeed({ onMessage: handle }) : new PumpPortalFeed({ onMessage: handle });
const registry = new TokenRegistry(feed, () => (loadConfig().fees.global_fee_platform_pct || 1.25) / 100);
const risk = new RiskManager(cfg);
const agent = new LearningAgent(cfg);
const jupCfg = cfg.data_sources?.jupiter_trending;
const jupiter = jupCfg?.enabled === false ? null : new JupiterTrending({
  window: jupCfg?.window || '5m',
  intervalSec: jupCfg?.interval_sec || 120,
  onDiscover: (s) => {
    if (!jupiterSeen.has(s.mint)) jupiterSeen.set(s.mint, Date.now());
    logEvent('jupiter_trending', { mint: s.mint, symbol: s.symbol, mcapUsd: s.mcapUsd, holders: s.holders, isPumpMint: s.isPumpMint });
    if (s.isPumpMint) console.log(`[jupiter] tren: ${s.symbol} MC $${s.mcapUsd} holders ${s.holders} (mint pump.fun)`);
  },
});
const chCfg = cfg.data_sources?.charon_signal;
const charon = chCfg?.enabled === false ? null : new CharonSignalFeed({
  intervalSec: chCfg?.interval_sec || 30,
  onSignal: (s) => {
    if (!charonSeen.has(s.mint)) charonSeen.set(s.mint, Date.now());
    const tracked = Boolean(registry.tokens.get(s.mint));
    logEvent('charon_signal', { mint: s.mint, symbol: s.symbol, mcapUsd: s.mcapUsd, sources: s.sources, holders: s.holders, trackedByPumpPortal: tracked });
    console.log(`[charon] sinyal: ${s.symbol} MC $${s.mcapUsd} sumber ${s.sources.join('+') || '-'}${tracked ? ' (sedang dilacak PumpPortal)' : ''}`);
  },
});
let broker = null;
let position = null;
const lastSkipLog = new Map();
// Mints seen recently in the auxiliary discovery sources (Charon signals,
// Jupiter trending), with first-seen timestamps. Used for confluence tagging
// on every entry and, only when the matching config toggle is ON, as a hard
// entry filter. Default: tagging only — the validated PumpPortal-only
// strategy stays untouched.
const charonSeen = new Map();
const jupiterSeen = new Map();
const signalFresh = (map, mint, windowMs) => {
  const at = map.get(mint);
  return at !== undefined && Date.now() - at <= windowMs;
};
function logSkip(token, reasons) {
  const key = reasons.join(',');
  const last = lastSkipLog.get(token.mint);
  if (!last || last.key !== key || Date.now() - last.at > 30000) {
    logEvent('skip', { mint: token.mint, symbol: token.symbol, reasons });
    lastSkipLog.set(token.mint, { key, at: Date.now() });
  }
}

function ensureBroker() {
  if (broker) return broker;
  cfg = loadConfig();
  broker = cfg.mode.DRY_RUN || DEMO ? new PaperBroker(cfg, feed) : new LiveBroker(cfg, feed);
  return broker;
}

function handle(msg) {
  const ev = registry.handle(msg);
  if (!ev) return;
  const token = ev.token;
  if (ev.kind === 'create') {
    if (token.mcUsd >= 1500 && token.mcUsd <= 60000 && !DEMO) feed.subscribeTokenTrade(token.mint);
    return;
  }
  if (ev.kind === 'migration') {
    if (position?.mint === token.mint) closePosition(token, 'migration');
    feed.unsubscribeTokenTrade(token.mint);
    return;
  }
  if (ev.kind === 'trade') {
    if (token.pendingEntry && (token.mcUsd < cfg.filter.mc_min_usd || token.mcUsd > cfg.filter.mc_max_usd)) token.pendingEntry = null;
    if (position?.mint === token.mint) checkExit(token);
    else if (!position) maybeEntry(token);
  }
}

async function maybeEntry(token) {
  cfg = loadConfig();
  const gate = risk.canOpen(position ? 1 : 0);
  if (!gate.ok) return;
  const isReEntry = token.reEntryCount > 0;
  if (isReEntry) {
    if (!cfg.buy.re_entry.enabled) return;
    if (token.reEntryCount >= cfg.buy.re_entry.max_per_token) return;
    if (Date.now() - token.lastExitAt < 5000) return; // cooldown
  }
  const size = cfg.capital.size_per_trade_sol *
    (isReEntry ? Math.pow(cfg.buy.re_entry.size_multiplier, token.reEntryCount) : 1);
  if (token.pendingEntry && Date.now() - token.pendingEntry.since > (cfg.filter.global_fee_pending_window_sec ?? 120) * 1000) token.pendingEntry = null;
  const verdict = evaluateEntry(token, cfg, size, Date.now(), { relaxedPattern: !!token.pendingEntry });
  if (!verdict.ok) {
    // If the ONLY blocker is the global fee still accumulating, keep watching this
    // token inside the zone instead of dropping it (pending entry).
    if (verdict.reasons.length === 1 && verdict.reasons[0].startsWith('global_fee_low') && !token.pendingEntry) {
      token.pendingEntry = { since: Date.now() };
      logEvent('pending_global_fee', { mint: token.mint, symbol: token.symbol, detail: verdict.reasons[0] });
    }
    logSkip(token, verdict.reasons);
    return;
  }
  const rate60 = registry.ratePer60s(token);
  if (!activityOk(rate60, cfg)) return;
  if (token.mcUsd > cfg.buy.anti_chase_mc_max_usd) return; // anti-chase guard at execution time
  // Optional hard filters from the auxiliary sources (default OFF). A token
  // must have appeared in the Charon signal feed (last 10 min) or the
  // Jupiter trending list (last 30 min). These sources poll slowly, so
  // enabling them will cut entry frequency sharply — experiment in dry run.
  if (cfg.buy.require_charon_signal && !signalFresh(charonSeen, token.mint, 10 * 60000)) { logSkip(token, ['no_charon_signal']); return; }
  if (cfg.buy.require_jupiter_trending && !signalFresh(jupiterSeen, token.mint, 30 * 60000)) { logSkip(token, ['no_jupiter_trending']); return; }
  const priceUsd = priceFromMc(token.mcUsd);
  try {
    const fill = await ensureBroker().buy({ mint: token.mint, solAmount: size, priceUsd, curve: token });
    position = {
      mint: token.mint, symbol: token.symbol, tokens: fill.tokens, costSol: size,
      entryPriceUsd: fill.fillPriceUsd ?? priceUsd, openedAt: Date.now(),
      entryType: isReEntry ? 'reentry' : 'first', reEntryIndex: token.reEntryCount,
      entryRate30: registry.ratePer30s(token), entryMcUsd: token.mcUsd, entryGlobalFeeSol: +(token.globalFeeSol || 0).toFixed(3),
      pattern: verdict.pattern || 'zone', devPct: token.devPct, txBuy: fill.txSig,
      charonSignaled: signalFresh(charonSeen, token.mint, 10 * 60000),
      jupiterTrending: signalFresh(jupiterSeen, token.mint, 30 * 60000),
    };
    logEvent('entry', { mint: token.mint, symbol: token.symbol, sizeSol: size, mcUsd: Math.round(token.mcUsd), pattern: verdict.pattern, entryType: position.entryType, charonSignaled: position.charonSignaled, jupiterTrending: position.jupiterTrending });
    console.log(`[entry] ${token.symbol} ${size.toFixed(3)} SOL @ MC $${Math.round(token.mcUsd)} (${verdict.pattern}${position.charonSignaled ? ',charon' : ''}${position.jupiterTrending ? ',jup' : ''})`);
  } catch (e) { console.error('[entry] failed:', e.message); }
}

function checkExit(token) {
  if (!position) return;
  if (liquidityDrain(token, loadConfig())) { closePosition(token, 'liquidity_drain'); return; }
  const priceUsd = priceFromMc(token.mcUsd);
  const res = evaluateExit(position, priceUsd, registry.ratePer30s(token), loadConfig());
  if (res.exit) closePosition(token, res.reason);
}

async function closePosition(token, reason) {
  if (!position) return;
  const pos = position; position = null; // free the slot before the async sell
  const priceUsd = priceFromMc(token.mcUsd);
  try {
    const out = await ensureBroker().sell({ position: pos, priceUsd, curve: token });
    const netSol = out.netSol ?? pos.costSol; // live mode: balance readback is a later refinement
    const pnlSol = netSol - pos.costSol;
    // Simulated fees (paper broker: curve 1% + PumpPortal local per side).
    const feeRate = 0.01 + (loadConfig().fees.pumpportal_local_pct_per_trade || 0) / 100;
    const feesSol = +(pos.costSol * feeRate + (netSol / (1 - feeRate)) * feeRate).toFixed(5);
    const trade = {
      feesSol,
      ts: new Date().toISOString(), mint: pos.mint, symbol: pos.symbol,
      entryType: pos.entryType, reEntryIndex: pos.reEntryIndex, pattern: pos.pattern,
      entryMcUsd: Math.round(pos.entryMcUsd), devPct: pos.devPct ? +pos.devPct.toFixed(2) : null,
      sizeSol: pos.costSol, entryPriceUsd: pos.entryPriceUsd, exitPriceUsd: out.fillPriceUsd ?? priceUsd,
      holdSec: Math.round((Date.now() - pos.openedAt) / 1000), exitReason: reason,
      pnlSol: +pnlSol.toFixed(5), pnlPct: +(100 * pnlSol / pos.costSol).toFixed(2),
      entryGlobalFeeSol: pos.entryGlobalFeeSol,
      entryGlobalFeeRatio: +(pos.entryGlobalFeeSol / (pos.entryMcUsd / 10000)).toFixed(2),
      charonSignaled: pos.charonSignaled || false, jupiterTrending: pos.jupiterTrending || false,
      mode: loadConfig().mode.DRY_RUN || DEMO ? 'dry' : 'live', txBuy: pos.txBuy, txSell: out.txSig,
    };
    logClosedTrade(trade);
    const tripped = risk.recordClose(pnlSol);
    token.reEntryCount += 1;
    token.lastExitAt = Date.now();
    logEvent('exit', { mint: pos.mint, reason, pnlSol: trade.pnlSol });
    console.log(`[exit] ${pos.symbol} ${reason} PnL ${trade.pnlSol} SOL (${trade.pnlPct}%) hold ${trade.holdSec}s`);
    if (tripped) {
      logEvent('kill_switch', { pnlToday: risk.state.realizedPnlSolToday });
      await notify(`swift — KILL SWITCH aktif. PnL hari ini ${risk.state.realizedPnlSolToday.toFixed(3)} SOL mencapai batas. Bot berhenti membuka posisi baru hari ini.`);
    }
  } catch (e) { console.error('[exit] failed:', e.message); position = pos; }
}

function getState() {
  const trades = readClosedTrades();
  const wins = trades.filter((t) => t.pnlSol > 0);
  return {
    config: loadConfig(), position,
    daily: risk.state,
    stats: {
      totalClosed: trades.length,
      winRatePct: trades.length ? +(100 * wins.length / trades.length).toFixed(1) : 0,
      totalPnlSol: +trades.reduce((a, t) => a + t.pnlSol, 0).toFixed(4),
      expectancyPct: trades.length ? +(trades.reduce((a, t) => a + t.pnlPct, 0) / trades.length).toFixed(2) : 0,
    },
    recentTrades: trades.slice(-15).reverse(),
    trending: jupiter ? jupiter.top(10) : [],
    charonSignals: charon ? charon.top(10) : [],
  };
}

feed.start();
if (jupiter) jupiter.start();
if (charon) charon.start();
const server = startMiniApp(getState, loadConfig().miniapp?.port || 8787, () => shutdown('tombol Stop di Mini App'));
console.log(`swift started | mode=${DEMO ? 'DEMO(mock)' : loadConfig().mode.DRY_RUN ? 'DRY RUN' : 'LIVE'} | size=${cfg.capital.size_per_trade_sol} SOL | zone=$${cfg.filter.mc_min_usd}-${cfg.filter.mc_max_usd}`);

const tickTimer = setInterval(() => {
  cfg = loadConfig();
  if (position) {
    const t = registry.tokens.get(position.mint);
    if (t) checkExit(t);
  }
  registry.prune();
  agent.reviewIfDue().catch(() => {});
}, 250);

const statusTimer = setInterval(() => {
  const feedInfo = feed.msgCount !== undefined ? ` feedMsgs=${feed.msgCount} kinds=${JSON.stringify(feed.kindCounts || {})}` : '';
  console.log(`[status] closed=${risk.state.totalClosed} today=${risk.state.tradesToday} pnlToday=${risk.state.realizedPnlSolToday.toFixed(4)} SOL position=${position ? position.symbol : '-'} tokens=${registry.tokens.size}${feedInfo}`);
}, 15000);

// Graceful stop: Ctrl+C di terminal, SIGTERM (pm2/systemd), atau tombol Stop di
// Mini App. Posisi yang sedang terbuka ditutup dulu (alasan exit: shutdown),
// lalu feed & server dimatikan dan proses keluar bersih. Stop kedua = paksa.
let shuttingDown = false;
async function shutdown(source) {
  if (shuttingDown) { console.log('[shutdown] stop kedua — keluar paksa'); process.exit(1); }
  shuttingDown = true;
  console.log(`[shutdown] stop diminta (${source}) — menutup posisi & mematikan bot...`);
  logEvent('shutdown', { source });
  const hardExit = setTimeout(() => { console.error('[shutdown] timeout — keluar paksa'); process.exit(1); }, 10000);
  try {
    clearInterval(tickTimer);
    clearInterval(statusTimer);
    if (position) {
      const t = registry.tokens.get(position.mint) || { mint: position.mint, symbol: position.symbol, mcUsd: position.entryMcUsd };
      await closePosition(t, 'shutdown');
    }
    try { feed.stop && feed.stop(); } catch { /* noop */ }
    try { jupiter?.stop(); } catch { /* noop */ }
    try { charon?.stop(); } catch { /* noop */ }
    try { server.close(); } catch { /* noop */ }
    await notify(`swift — bot dihentikan (${source}). PnL hari ini ${risk.state.realizedPnlSolToday.toFixed(4)} SOL, total trade tertutup ${risk.state.totalClosed}.`);
  } catch (e) { console.error('[shutdown] error:', e.message); }
  clearTimeout(hardExit);
  console.log('[shutdown] bot berhenti bersih.');
  process.exit(0);
}
process.on('SIGINT', () => shutdown('Ctrl+C'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
