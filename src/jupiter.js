// Jupiter trending discovery feed (auxiliary source, Charon-style source #4).
// Polls Jupiter's top-trending tokens and keeps a local snapshot. This is a
// DISCOVERY/context source only: it carries no bonding-curve reserves, so it
// never triggers entries by itself. PumpPortal remains the primary feed;
// this gives the bot a second pair of eyes (and the Mini App a trending card)
// even while PumpPortal is unreachable.
export class JupiterTrending {
  constructor({ onDiscover, window = '5m', intervalSec = 120 } = {}) {
    this.onDiscover = onDiscover || (() => {});
    this.window = window;
    this.intervalSec = intervalSec;
    this.tokens = new Map(); // mint -> snapshot
    this.timer = null;
    this.key = process.env.JUPITER_API_KEY || '';
    this.failStreak = 0;
  }

  start() {
    this.poll();
    this.timer = setInterval(() => this.poll(), this.intervalSec * 1000);
  }

  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  async poll() {
    try {
      const headers = this.key ? { 'x-api-key': this.key } : {};
      const r = await fetch(`https://api.jup.ag/tokens/v2/toptrending/${this.window}`, { headers });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const list = await r.json();
      this.failStreak = 0;
      const now = Date.now();
      for (const t of list) {
        const snap = {
          mint: t.id, symbol: t.symbol || '?', name: t.name || '',
          mcapUsd: Math.round(t.mcap || 0), priceUsd: t.usdPrice || 0,
          liquidityUsd: Math.round(t.liquidity || 0), holders: t.holderCount || 0,
          buys5m: t.stats5m?.numBuys ?? null, sells5m: t.stats5m?.numSells ?? null,
          traders5m: t.stats5m?.numTraders ?? null,
          isPumpMint: typeof t.id === 'string' && t.id.endsWith('pump'),
          seenAt: now,
        };
        if (!this.tokens.has(t.id)) this.onDiscover(snap);
        this.tokens.set(t.id, snap);
      }
      // keep the map bounded: drop entries not seen for 30 minutes
      for (const [mint, s] of this.tokens) if (now - s.seenAt > 30 * 60000) this.tokens.delete(mint);
    } catch (e) {
      this.failStreak += 1;
      if (this.failStreak <= 2 || this.failStreak % 10 === 0) console.error('[jupiter] poll gagal:', e.message);
    }
  }

  top(n = 10) {
    return [...this.tokens.values()].sort((a, b) => b.mcapUsd - a.mcapUsd).slice(0, n);
  }

  get size() { return this.tokens.size; }
}
