// Charon signal server feed (auxiliary source, Charon-style source #1).
// Polls the maintainer's signal API (api.thecharon.xyz) with the user's own
// key (env SIGNAL_SERVER_KEY — entered on the VPS only, never in chat).
// Signals are DISCOVERY/context: they carry market data but no bonding-curve
// reserves, so they never trigger entries by themselves. They are logged,
// cross-checked against the PumpPortal registry, and shown in the Mini App.
export class CharonSignalFeed {
  constructor({ onSignal, intervalSec = 30 } = {}) {
    this.onSignal = onSignal || (() => {});
    this.intervalSec = intervalSec;
    this.base = (process.env.SIGNAL_SERVER_URL || 'https://api.thecharon.xyz').replace(/\/+$/, '');
    this.key = process.env.SIGNAL_SERVER_KEY || '';
    this.signals = new Map(); // mint -> latest signal snapshot
    this.seen = new Map(); // dedupe key -> ts
    this.timer = null;
    this.failStreak = 0;
    this.warnedNoKey = false;
  }

  get enabled() { return Boolean(this.key); }

  start() {
    if (!this.enabled) {
      if (!this.warnedNoKey) { console.log('[charon] SIGNAL_SERVER_KEY belum diisi — sumber sinyal Charon nonaktif.'); this.warnedNoKey = true; }
      return;
    }
    this.poll();
    this.timer = setInterval(() => this.poll(), this.intervalSec * 1000);
  }

  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  async poll() {
    try {
      const url = `${this.base}/api/signals?limit=100&minSources=1`;
      const r = await fetch(url, { headers: { 'x-api-key': this.key } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.json();
      this.failStreak = 0;
      const now = Date.now();
      for (const s of data.signals || []) {
        if (!s.mint) continue;
        const snap = {
          mint: s.mint, symbol: s.symbol || '?', name: s.name || '',
          sources: s.sources || [], sourceCount: s.sourceCount || (s.sources ? s.sources.length : 1),
          mcapUsd: Math.round(s.marketCapUsd || 0), priceUsd: s.priceUsd || 0,
          liquidityUsd: Math.round(s.liquidityUsd || 0), holders: s.holders || 0,
          buys5m: s.trending?.buys ?? null, sells5m: s.trending?.sells ?? null,
          hasFeeClaim: Boolean(s.feeClaim), graduated: Boolean(s.graduated),
          seenAt: now,
        };
        this.signals.set(s.mint, snap);
        const dedupe = `${s.mint}:${[...snap.sources].sort().join('+')}`;
        if (!this.seen.has(dedupe)) { this.seen.set(dedupe, now); this.onSignal(snap); }
      }
      for (const [k, ts] of this.seen) if (now - ts > 10 * 60000) this.seen.delete(k);
      for (const [mint, s] of this.signals) if (now - s.seenAt > 30 * 60000) this.signals.delete(mint);
    } catch (e) {
      this.failStreak += 1;
      if (this.failStreak <= 2 || this.failStreak % 10 === 0) console.error('[charon] poll gagal:', e.message);
    }
  }

  top(n = 10) {
    return [...this.signals.values()].sort((a, b) => b.mcapUsd - a.mcapUsd).slice(0, n);
  }

  get size() { return this.signals.size; }
}
