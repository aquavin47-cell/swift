import WebSocket from 'ws';

// Live feed from PumpPortal. One WebSocket connection only (extra connections draw an hourly ban).
// Emits PumpPortal-shaped messages: create / buy / sell / complete(migration).
export class PumpPortalFeed {
  constructor({ onMessage }) {
    this.onMessage = onMessage;
    this.ws = null;
    this.backoff = 1000;
    this.subscribedMints = new Set();
    this.solUsd = Number(process.env.SOL_USD_FALLBACK || 66.87);
    this.key = process.env.PUMPPORTAL_API_KEY || '';
    this.stopped = false;
    this.priceTimer = null;
    this.reconnectTimer = null;
    this.failStreak = 0;
    this.msgCount = 0;
    this.kindCounts = {};
    this.noticesShown = 0;
  }

  start() {
    this.refreshSolPrice();
    this.priceTimer = setInterval(() => this.refreshSolPrice(), 60000);
    this.connect();
  }

  stop() {
    this.stopped = true;
    if (this.priceTimer) clearInterval(this.priceTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    try { this.ws?.close(); } catch { /* noop */ }
    this.ws = null;
  }

  async refreshSolPrice() {
    try {
      const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd');
      const j = await r.json();
      if (j?.solana?.usd) this.solUsd = j.solana.usd;
    } catch { /* keep last known */ }
  }

  connect() {
    const url = 'wss://pumpportal.fun/api/data' + (this.key ? `?api-key=${this.key}` : '');
    this.ws = new WebSocket(url);
    this.ws.on('open', () => {
      this.backoff = 1000;
      this.failStreak = 0;
      this.send({ method: 'subscribeNewToken' });
      this.send({ method: 'subscribeMigration' });
      for (const m of this.subscribedMints) this.send({ method: 'subscribeTokenTrade', keys: [m] });
      console.log('[data] PumpPortal connected');
    });
    this.ws.on('message', (buf) => {
      let msg;
      try { msg = JSON.parse(buf.toString()); } catch { return; }
      this.msgCount += 1;
      const kind = msg.txType || 'other';
      this.kindCounts[kind] = (this.kindCounts[kind] || 0) + 1;
      // Server notices (subscription errors, funding warnings) have no txType.
      // Make the first few visible instead of swallowing them silently.
      if (!msg.txType && this.noticesShown < 5) {
        this.noticesShown += 1;
        console.log('[data] pesan server:', JSON.stringify(msg).slice(0, 200));
      }
      this.onMessage(msg);
    });
    this.ws.on('close', () => this.reconnect());
    this.ws.on('error', (err) => { console.error('[data] ws error:', err.message); try { this.ws.close(); } catch { /* noop */ } });
    this.ws.on('unexpected-response', (req, res) => {
      this.failStreak += 1;
      console.error(`[data] handshake ditolak server: HTTP ${res.statusCode} (502 biasanya = API key kosong/tidak dikenal)`);
      res.resume();
      try { this.ws.terminate(); } catch { /* noop */ }
    });
  }

  reconnect() {
    if (this.stopped) return;
    let wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, 300000);
    // PumpPortal can temporarily ban (about an hour) keys/IPs that churn
    // connections. After repeated handshake rejections, slow right down
    // instead of feeding the storm.
    if (this.failStreak >= 5) {
      wait = Math.max(wait, 900000);
      console.error('[data] 5x handshake ditolak berturut-turut — jeda 15 menit (menghindari ban sementara PumpPortal akibat koneksi berulang).');
    }
    console.log(`[data] disconnected, reconnect in ${wait}ms`);
    this.reconnectTimer = setTimeout(() => this.connect(), wait);
  }

  send(obj) { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj)); }

  subscribeTokenTrade(mint) {
    if (this.subscribedMints.has(mint)) return;
    this.subscribedMints.add(mint);
    this.send({ method: 'subscribeTokenTrade', keys: [mint] });
  }

  unsubscribeTokenTrade(mint) {
    if (!this.subscribedMints.delete(mint)) return;
    this.send({ method: 'unsubscribeTokenTrade', keys: [mint] });
  }
}

// Token registry: turns raw PumpPortal messages into per-token state the strategy reads.
export class TokenRegistry {
  constructor(feed, feeRateFn = () => 0.0125) {
    this.feed = feed;
    this.feeRateFn = feeRateFn;
    this.tokens = new Map();
  }

  handle(msg) {
    const now = Date.now();
    if (msg.txType === 'create') {
      const totalSupply = 1e9;
      const devTokens = Number(msg.tokenAmount || 0);
      const t = {
        mint: msg.mint, symbol: msg.symbol || '?', name: msg.name || '',
        creator: msg.traderPublicKey || null, createdAt: now,
        devTokens, devPct: totalSupply ? (devTokens / totalSupply) * 100 : null,
        mcUsd: Number(msg.marketCapSol || 0) * this.feed.solUsd,
        vSolCurve: Number(msg.vSolInBondingCurve || 0),
        vTokensCurve: Number(msg.vTokensInBondingCurve || 0),
        realSolEst: Math.max(0, Number(msg.vSolInBondingCurve || 0) - 30),
        prevMcUsd: null, seenTrade: false, tradeTimes: [], lastTradeAt: now, migrated: false,
        reEntryCount: 0, lastExitAt: 0, traderStats: new Map(), tradeCount: 0, globalFeeSol: 0, pendingEntry: null,
      };
      if (msg.solAmount) t.globalFeeSol += Number(msg.solAmount) * this.feeRateFn();
      this.tokens.set(msg.mint, t);
      return { kind: 'create', token: t };
    }
    const t = this.tokens.get(msg.mint);
    if (!t) return null;
    if (msg.txType === 'complete' || msg.txType === 'migrate') { t.migrated = true; return { kind: 'migration', token: t }; }
    if (msg.txType === 'buy' || msg.txType === 'sell') {
      // First trade after creation: keep prevMcUsd null so the birth pattern
      // (first observation inside the zone while the token is young) can fire.
      // Before this fix the first trade overwrote prevMcUsd immediately, which
      // made birth entries impossible in live mode — entries only happened via
      // the global-fee pending path, with no timing requirement at all.
      if (t.seenTrade) t.prevMcUsd = t.mcUsd;
      t.seenTrade = true;
      if (msg.marketCapSol) t.mcUsd = Number(msg.marketCapSol) * this.feed.solUsd;
      if (msg.vSolInBondingCurve) { t.vSolCurve = Number(msg.vSolInBondingCurve); t.realSolEst = Math.max(0, t.vSolCurve - 30); }
      if (msg.vTokensInBondingCurve) t.vTokensCurve = Number(msg.vTokensInBondingCurve);
      t.tradeTimes.push(now);
      t.lastTradeAt = now;
      t.tradeCount += 1;
      if (msg.solAmount) t.globalFeeSol += Number(msg.solAmount) * this.feeRateFn();
      const w = msg.traderPublicKey;
      if (w) {
        let st = t.traderStats.get(w);
        if (!st) { if (t.traderStats.size < 1000) { st = { buys: 0, sells: 0 }; t.traderStats.set(w, st); } }
        if (st) { if (msg.txType === 'buy') st.buys += 1; else st.sells += 1; }
      }
      // On-chain feed: the creator's holding is not in CreateEvent, so track
      // it from the creator's own trades (net buys minus sells). The dev buy
      // normally lands in the same transaction as the create, so devPct is
      // correct before any entry evaluation on that token. PumpPortal's
      // create message already carries the dev amount, so this runs only for
      // the on-chain feed (avoids double counting).
      if (this.feed.isOnChain && w === t.creator && typeof msg.tokenAmount === 'number') {
        t.devTokens = (t.devTokens || 0) + (msg.txType === 'buy' ? msg.tokenAmount : -msg.tokenAmount);
        t.devPct = Math.max(0, t.devTokens) / 1e9 * 100;
      }
      const cutoff = now - 120000;
      while (t.tradeTimes.length && t.tradeTimes[0] < cutoff) t.tradeTimes.shift();
      return { kind: 'trade', token: t };
    }
    return null;
  }

  ratePer60s(t, now = Date.now()) {
    const cutoff = now - 60000;
    return t.tradeTimes.filter((x) => x >= cutoff).length;
  }

  ratePer30s(t, now = Date.now()) {
    const cutoff = now - 30000;
    return t.tradeTimes.filter((x) => x >= cutoff).length;
  }

  prune(now = Date.now()) {
    for (const [mint, t] of this.tokens) {
      if (now - t.lastTradeAt > 10 * 60000) { this.feed.unsubscribeTokenTrade(mint); this.tokens.delete(mint); }
    }
  }
}
