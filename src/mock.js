// Simulated PumpPortal-style feed for offline testing of the whole pipeline.
// Not used in production. Produces create/trade messages with the same shapes.
export class MockFeed {
  constructor({ onMessage }) {
    this.onMessage = onMessage;
    this.solUsd = 67;
    this.key = '';
    this.timers = [];
  }

  start() {
    const spawn = () => { this.spawnToken(); this.timers.push(setTimeout(spawn, 4000 + Math.random() * 3000)); };
    spawn();
    this.timers.push(setTimeout(spawn, 1500));
  }

  stop() { for (const t of this.timers) { clearTimeout(t); clearInterval(t); } this.timers = []; }

  subscribeTokenTrade() {}
  unsubscribeTokenTrade() {}

  spawnToken() {
    const mint = 'Mock' + Math.random().toString(36).slice(2, 10) + 'pump';
    const devPct = Math.random() < 0.65 ? Math.random() * 0.8 : 1.5 + Math.random() * 6.5;
    let mcUsd = 2000 + Math.random() * 5000;
    const hot = Math.random() < 0.6;
    const thin = Math.random() < 0.25; // thin curve reserves: liquidity filter must reject these
    const washed = Math.random() < 0.25; // 2 wallets trading with themselves: wash guard must reject these
    const walletPool = washed ? ['WasherA', 'WasherB']
      : Array.from({ length: 30 }, (_, i) => 'Wallet' + i);
    const curveOf = (mc) => {
      const priceSol = (mc / this.solUsd) / 1e9;
      const vTokens = Math.max(250e6, 1073e6 - Math.max(0, mc - 3000) * 8000);
      const vSol = priceSol * vTokens * (thin ? 0.03 : 1);
      return { vSolInBondingCurve: vSol, vTokensInBondingCurve: vTokens };
    };
    const drift = (Math.random() - 0.42) * 0.004; // slight upward bias for some tokens
    this.onMessage({
      txType: 'create', mint, symbol: 'MCK' + Math.floor(Math.random() * 999),
      name: 'Mock Token', traderPublicKey: 'DevMockWallet',
      tokenAmount: (devPct / 100) * 1e9, solAmount: 0.5 + Math.random() * 2.5, marketCapSol: mcUsd / this.solUsd, ...curveOf(mcUsd),
    });
    const born = Date.now();
    const iv = setInterval(() => {
      if (Date.now() - born > 55000) { clearInterval(iv); return; }
      if (!hot && Math.random() > 0.04) return; // cold token: sparse trades, fails activity filter
      mcUsd *= 1 + drift + (Math.random() - 0.5) * 0.09;
      if (mcUsd < 300) mcUsd = 300;
      this.onMessage({
        txType: Math.random() < 0.55 ? 'buy' : 'sell', mint,
        traderPublicKey: walletPool[Math.floor(Math.random() * walletPool.length)], solAmount: hot ? 0.2 + Math.random() * 1.0 : 0.05 + Math.random() * 0.3,
        marketCapSol: mcUsd / this.solUsd, ...curveOf(mcUsd),
      });
    }, 120);
    this.timers.push(iv);
  }
}
