import { Connection, Keypair, VersionedTransaction } from '@solana/web3.js';

// Paper broker for DRY_RUN. Fills are priced from the live trade stream (MC based),
// with pump.fun curve fee + PumpPortal local fee + adverse slippage simulated,
// so dry-run PnL is honest about the costs the live mode will pay.
export class PaperBroker {
  constructor(cfg, feed) { this.cfg = cfg; this.feed = feed; }

  feeRate() { return 0.01 + (this.cfg.fees.pumpportal_local_pct_per_trade || 0) / 100; }

  async buy({ mint, solAmount, priceUsd, curve }) {
    const effSol = solAmount * (1 - this.feeRate());
    if (curve?.vSolCurve > 0 && curve?.vTokensCurve > 0) {
      // Constant-product fill against the virtual curve reserves: real price impact included.
      const { vSolCurve: vs, vTokensCurve: vt } = curve;
      const tokens = vt - (vs * vt) / (vs + effSol);
      return { tokens, fillPriceUsd: (effSol / tokens) * this.feed.solUsd, txSig: 'paper-buy' };
    }
    const slip = (this.cfg.sim?.slippage_pct ?? 2) / 100;
    const fillPriceUsd = priceUsd * (1 + slip);
    const tokens = (effSol * this.feed.solUsd) / fillPriceUsd;
    return { tokens, fillPriceUsd, txSig: 'paper-buy' };
  }

  async sell({ position, priceUsd, curve }) {
    if (curve?.vSolCurve > 0 && curve?.vTokensCurve > 0) {
      const { vSolCurve: vs, vTokensCurve: vt } = curve;
      const grossSol = vs - (vs * vt) / (vt + position.tokens);
      const netSol = grossSol * (1 - this.feeRate());
      return { netSol, fillPriceUsd: (grossSol / position.tokens) * this.feed.solUsd, txSig: 'paper-sell' };
    }
    const slip = (this.cfg.sim?.slippage_pct ?? 2) / 100;
    const fillPriceUsd = priceUsd * (1 - slip);
    const grossSol = (position.tokens * fillPriceUsd) / this.feed.solUsd;
    const netSol = grossSol * (1 - this.feeRate());
    return { netSol, fillPriceUsd, txSig: 'paper-sell' };
  }
}

// Live broker. PumpPortal LOCAL mode only: PumpPortal builds the transaction,
// the bot wallet on this server signs it, our own RPC sends it.
// The private key never leaves this machine.
export class LiveBroker {
  constructor(cfg, feed) {
    this.cfg = cfg; this.feed = feed;
    const raw = process.env.BOT_WALLET_PRIVATE_KEY || '';
    if (!raw) throw new Error('BOT_WALLET_PRIVATE_KEY missing');
    let secret;
    if (raw.trim().startsWith('[')) secret = Uint8Array.from(JSON.parse(raw));
    else secret = decodeBase58(raw);
    this.keypair = Keypair.fromSecretKey(secret);
    this.rpcUrls = [process.env.SOLANA_RPC_URL, process.env.SOLANA_RPC_URL_2].filter(Boolean);
    if (!this.rpcUrls.length) throw new Error('SOLANA_RPC_URL missing');
    this.apiKey = process.env.PUMPPORTAL_API_KEY || '';
  }

  async tradeLocal(action, mint, amount, denominatedInSol) {
    const url = `https://pumpportal.fun/api/trade-local${this.apiKey ? `?api-key=${this.apiKey}` : ''}`;
    const res = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        publicKey: this.keypair.publicKey.toBase58(), action, mint,
        denominatedInSol, amount, slippage: this.cfg.buy.slippage_pct,
        priorityFee: 0.0005, pool: 'pump',
      }),
    });
    if (!res.ok) throw new Error(`trade-local HTTP ${res.status}`);
    const buf = new Uint8Array(await res.arrayBuffer());
    const tx = VersionedTransaction.deserialize(buf);
    tx.sign([this.keypair]);
    let lastErr;
    for (const rpc of this.rpcUrls) { // failover across our own endpoints, each within its plan limits
      try {
        const conn = new Connection(rpc, 'confirmed');
        const sig = await conn.sendTransaction(tx);
        await conn.confirmTransaction(sig, 'confirmed');
        return sig;
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('all RPC endpoints failed');
  }

  async buy({ mint, solAmount }) {
    const sig = await this.tradeLocal('buy', mint, solAmount, true);
    // Token amount received is read back from the wallet balance by the caller if needed.
    return { tokens: null, fillPriceUsd: null, txSig: sig };
  }

  async sell({ position }) {
    const sig = await this.tradeLocal('sell', position.mint, '100%', false);
    return { netSol: null, fillPriceUsd: null, txSig: sig };
  }
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function decodeBase58(str) {
  const bytes = [0];
  for (const ch of str) {
    const val = B58.indexOf(ch);
    if (val < 0) throw new Error('invalid base58 in private key');
    let carry = val;
    for (let i = 0; i < bytes.length; i++) { carry += bytes[i] * 58; bytes[i] = carry & 0xff; carry >>= 8; }
    while (carry) { bytes.push(carry & 0xff); carry >>= 8; }
  }
  for (const ch of str) { if (ch === '1') bytes.push(0); else break; }
  return Uint8Array.from(bytes.reverse());
}
