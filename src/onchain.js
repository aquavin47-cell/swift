import WebSocket from 'ws';

// Direct on-chain feed: reads the pump.fun program's logs via a Solana RPC
// WebSocket (logsSubscribe) and decodes the Anchor events (CreateEvent /
// TradeEvent / CompleteEvent / CompletePumpAmmMigrationEvent) from the
// "Program data:" log lines. Emits PumpPortal-shaped messages, so
// TokenRegistry and the strategy need no changes.
//
// This is the raw source PumpPortal/Shrine/etc. repackage — no API key, no
// meter, no third party. Goal: replace PumpPortal's data feed entirely.
// Verified live 2026-12-05: logsSubscribe on the free official RPC streams
// ~200-550 notifications/sec; CreateEvent decodes exactly (all fields,
// exact buffer consumption) and birth reserves are vSol=30, vTokens=
// 1,073,000,000 (MC ~28 SOL at birth).
//
// Event layouts from the official IDL (pump-fun/pump-public-docs,
// idl/pump.json). Discriminators are sha256("event:<Name>")[0..8].
// TradeEvent is only parsed through its first 10 fields (mint .. real
// reserves) — everything the strategy needs; the long tail (fees, vec,
// quote fields) is ignored.
//
// Notes / known limits:
// - SOL quote is signalled by quote_mint == System Program address
//   (1111...), not WSOL. Non-SOL quotes (USD1, ...) are skipped: the
//   strategy prices everything in SOL.
// - The creator's holding is NOT in CreateEvent. The dev buy normally
//   arrives as a TradeEvent in the same transaction (processed right after
//   the create, before any entry evaluation), and TokenRegistry tracks the
//   creator's net trades for on-chain feeds — see data.js. If the dev buys
//   in a later transaction, devPct stays 0 until that trade lands.
// - Failed transactions (value.err set) are skipped: their events never
//   changed on-chain state.
// - 'processed' commitment is used for speed (~1 slot). If events ever
//   prove lossy on a weak RPC, switch to 'confirmed'.

export const PUMP_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
export const SYSTEM_PROGRAM = '11111111111111111111111111111111';
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
const SOL_QUOTES = new Set([SYSTEM_PROGRAM, WSOL_MINT]);

const DISC = {
  create: Buffer.from('1b72a94ddeeb6376', 'hex'),
  trade: Buffer.from('bddb7fd34ee661ee', 'hex'),
  complete: Buffer.from('5f72619cd42e9808', 'hex'),
  migrate: Buffer.from('bde95db95c94ea94', 'hex'),
};

const LAMPORTS_PER_SOL = 1e9;
const TOKEN_DECIMALS = 1e6;
const TOTAL_SUPPLY_TOKENS = 1e9;

// Minimal base58 (no extra dependency).
const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58Encode(buf) {
  let zeros = 0;
  while (zeros < buf.length && buf[zeros] === 0) zeros++;
  let n = 0n;
  for (const b of buf) n = (n << 8n) | BigInt(b);
  let s = '';
  while (n > 0n) { s = B58_ALPHABET[Number(n % 58n)] + s; n /= 58n; }
  return '1'.repeat(zeros) + s;
}

class Reader {
  constructor(buf) { this.buf = buf; this.o = 8; } // skip 8-byte discriminator
  u64() { const v = this.buf.readBigUInt64LE(this.o); this.o += 8; return v; }
  i64() { const v = this.buf.readBigInt64LE(this.o); this.o += 8; return v; }
  u8() { return this.buf[this.o++]; }
  bool() { return this.buf[this.o++] !== 0; }
  pubkey() { const p = base58Encode(this.buf.subarray(this.o, this.o + 32)); this.o += 32; return p; }
  str() {
    const len = this.buf.readUInt32LE(this.o); this.o += 4;
    const s = this.buf.subarray(this.o, this.o + len).toString('utf8'); this.o += len;
    return s;
  }
}

// Market cap in SOL from virtual reserves:
// price = (vSol SOL) / (vTokens tokens); MC = price * 1e9 supply
//       = vSol_lamports / vTokens_raw * 1e6
export function mcSolFromReserves(vSolLamports, vTokensRaw) {
  if (!vTokensRaw) return 0;
  return (Number(vSolLamports) / Number(vTokensRaw)) * 1e6;
}

export function decodeCreateEvent(buf) {
  const r = new Reader(buf);
  const ev = {
    name: r.str(), symbol: r.str(), uri: r.str(),
    mint: r.pubkey(), bondingCurve: r.pubkey(), user: r.pubkey(), creator: r.pubkey(),
    timestamp: r.i64(),
    virtualTokenReserves: r.u64(), virtualSolReserves: r.u64(), realTokenReserves: r.u64(),
    tokenTotalSupply: r.u64(), tokenProgram: r.pubkey(),
    isMayhemMode: r.bool(), isCashbackEnabled: r.bool(), quoteMint: r.pubkey(),
    virtualQuoteReserves: r.u64(), creatorFeeBps: r.u64(),
    isHolderReward: r.bool(), depth: r.u8(),
  };
  ev.consumedExactly = (r.o === buf.length);
  return ev;
}

export function decodeTradeEvent(buf) {
  const r = new Reader(buf);
  const ev = {
    mint: r.pubkey(), solAmount: r.u64(), tokenAmount: r.u64(), isBuy: r.bool(),
    user: r.pubkey(), timestamp: r.i64(),
    virtualSolReserves: r.u64(), virtualTokenReserves: r.u64(),
    realSolReserves: r.u64(), realTokenReserves: r.u64(),
  };
  ev.mcSol = mcSolFromReserves(ev.virtualSolReserves, ev.virtualTokenReserves);
  ev.vSol = Number(ev.virtualSolReserves) / LAMPORTS_PER_SOL;
  ev.vTokens = Number(ev.virtualTokenReserves) / TOKEN_DECIMALS;
  return ev;
}

export function decodeCompleteEvent(buf) {
  const r = new Reader(buf);
  return { user: r.pubkey(), mint: r.pubkey(), bondingCurve: r.pubkey(), timestamp: r.i64(), quoteMint: r.pubkey() };
}

// Parse one logsSubscribe notification into PumpPortal-shaped messages.
// Returns an array (usually 0-2 messages; a create tx also carries the dev buy).
// Each message carries an internal _dedupeKey (signature + raw event bytes):
// logsSubscribe delivers every event TWICE (observed live 2026-12-05 —
// every CreateEvent/TradeEvent appears twice under the same signature),
// and without dedup trade counts, devPct and the global-fee estimate would
// all double. The feed strips the key before emitting.
export function messagesFromLogs(logs, signature) {
  const out = [];
  for (const line of logs || []) {
    if (!line.startsWith('Program data: ')) continue;
    const raw = line.slice('Program data: '.length);
    const dedupeKey = signature ? `${signature}:${raw}` : null;
    let buf;
    try { buf = Buffer.from(raw, 'base64'); } catch { continue; }
    if (buf.length < 8) continue;
    const disc = buf.subarray(0, 8);
    try {
      if (disc.equals(DISC.create)) {
        const ev = decodeCreateEvent(buf);
        if (!ev.consumedExactly) continue; // layout drift — ignore rather than emit garbage
        if (!SOL_QUOTES.has(ev.quoteMint)) { out.push({ _skip: 'non_sol_quote' }); continue; }
        out.push({
          txType: 'create', mint: ev.mint, symbol: ev.symbol, name: ev.name,
          traderPublicKey: ev.creator, tokenAmount: 0, // dev buy arrives as a TradeEvent right after
          marketCapSol: mcSolFromReserves(ev.virtualSolReserves, ev.virtualTokenReserves),
          vSolInBondingCurve: Number(ev.virtualSolReserves) / LAMPORTS_PER_SOL,
          vTokensInBondingCurve: Number(ev.virtualTokenReserves) / TOKEN_DECIMALS,
          bondingCurve: ev.bondingCurve, _dedupeKey: dedupeKey,
        });
      } else if (disc.equals(DISC.trade)) {
        const ev = decodeTradeEvent(buf);
        if (ev.virtualSolReserves === 0n || ev.virtualTokenReserves === 0n) { out.push({ _skip: 'zero_reserves' }); continue; }
        out.push({
          txType: ev.isBuy ? 'buy' : 'sell', mint: ev.mint, traderPublicKey: ev.user,
          solAmount: Number(ev.solAmount) / LAMPORTS_PER_SOL,
          tokenAmount: Number(ev.tokenAmount) / TOKEN_DECIMALS,
          marketCapSol: ev.mcSol,
          vSolInBondingCurve: ev.vSol, vTokensInBondingCurve: ev.vTokens,
          _dedupeKey: dedupeKey,
        });
      } else if (disc.equals(DISC.complete) || disc.equals(DISC.migrate)) {
        const ev = decodeCompleteEvent(buf);
        out.push({ txType: 'migrate', mint: ev.mint, _dedupeKey: dedupeKey });
      }
    } catch { /* unparseable event — skip */ }
  }
  return out;
}

// Default public WS endpoints, tried in order. When one rate-limits (HTTP 429)
// or drops, the feed rolls to the next one instead of hammering the same URL.
export const DEFAULT_RPC_WS_URLS = [
  'wss://api.mainnet-beta.solana.com',
  'wss://solana-rpc.publicnode.com',
];

// Build the endpoint list: an explicit plural list wins; a single URL (env or
// config) is tried first, then the defaults fill in behind it, so a limited
// endpoint always has somewhere to roll to.
export function resolveRpcWsUrls({ rpcWsUrl, rpcWsUrls } = {}) {
  const split = (s) => (s || '').split(',').map((x) => x.trim()).filter(Boolean);
  const plural = Array.isArray(rpcWsUrls)
    ? rpcWsUrls.map((x) => String(x).trim()).filter(Boolean)
    : split(rpcWsUrls);
  const single = (rpcWsUrl || '').trim();
  const urls = plural.length ? [...new Set(plural)] : [...DEFAULT_RPC_WS_URLS];
  if (single && !urls.includes(single)) urls.unshift(single);
  return urls;
}

export class OnChainFeed {
  constructor({ onMessage, rpcWsUrl, rpcWsUrls }) {
    this.onMessage = onMessage;
    this.urls = resolveRpcWsUrls({ rpcWsUrl, rpcWsUrls });
    this.urlIdx = 0;
    this.rpcWsUrl = this.urls[0];
    this.isOnChain = true;
    this.ws = null;
    this.stopped = false;
    this.backoff = 1000;
    this.reconnectTimer = null;
    this.priceTimer = null;
    this.solUsd = Number(process.env.SOL_USD_FALLBACK || 66.87);
    this.msgCount = 0;
    this.kindCounts = {};
    this.decodedEvents = 0;
    this.parseErrors = 0;
    this.skippedNonSol = 0;
    this.droppedZeroReserve = 0;
    this.duplicateEvents = 0;
    this.seenEvents = new Set();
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
    this.rpcWsUrl = this.urls[this.urlIdx];
    this.ws = new WebSocket(this.rpcWsUrl);
    this.ws.on('open', () => {
      this.backoff = 1000;
      this.ws.send(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'logsSubscribe',
        params: [{ mentions: [PUMP_PROGRAM] }, { commitment: 'processed' }],
      }));
      console.log(`[data] On-chain feed connected (${this.rpcWsUrl})`);
    });
    this.ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (msg.method !== 'logsNotification') return;
      const value = msg.params?.result?.value;
      if (!value || value.err) return; // failed tx: its events never changed state
      this.msgCount += 1;
      let decoded = 0;
      for (const m of messagesFromLogs(value.logs, value.signature)) {
        if (m._skip === 'non_sol_quote') { this.skippedNonSol += 1; continue; }
        if (m._skip === 'zero_reserves') { this.droppedZeroReserve += 1; continue; }
        if (m._dedupeKey) {
          if (this.seenEvents.has(m._dedupeKey)) { this.duplicateEvents += 1; continue; }
          this.seenEvents.add(m._dedupeKey);
          if (this.seenEvents.size > 50000) this.seenEvents.clear();
          delete m._dedupeKey;
        }
        decoded += 1;
        const kind = m.txType || 'other';
        this.kindCounts[kind] = (this.kindCounts[kind] || 0) + 1;
        this.onMessage(m);
      }
      this.decodedEvents += decoded;
    });
    this.ws.on('close', () => this.reconnect());
    this.ws.on('error', (err) => { console.error('[data] on-chain ws error:', err.message); try { this.ws.close(); } catch { /* noop */ } });
  }

  reconnect() {
    if (this.stopped) return;
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, 300000);
    // Roll to the next endpoint so a rate-limited (429) URL gets a rest
    // instead of being hammered on every retry. Single funnel: both the
    // error handler (via close) and plain closes land here, so each failed
    // attempt rotates exactly once.
    const prev = this.rpcWsUrl;
    this.urlIdx = (this.urlIdx + 1) % this.urls.length;
    console.log(`[data] on-chain disconnected (${prev}), reconnect in ${wait}ms -> ${this.urls[this.urlIdx]}`);
    this.reconnectTimer = setTimeout(() => this.connect(), wait);
  }

  // No per-token subscriptions on-chain: the stream already carries every
  // trade. Kept as no-ops so index.js needs no feed-specific branches.
  subscribeTokenTrade(_mint) { /* noop */ }
  unsubscribeTokenTrade(_mint) { /* noop */ }
}
