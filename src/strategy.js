// Strategy rules from point 4 of the build list. Pure functions over token state.

// Should we subscribe to this token's trade stream? The subscribe range is
// EXACTLY the entry filter zone (mc_min_usd..mc_max_usd) — no noise. Tokens
// born outside the zone never get a trade subscription, so their trades are
// never streamed and never metered. Trade-off, accepted by the user 2026-12-05:
// cross-up entries from tokens born below the zone and dip entries from tokens
// born above it are lost; birth entries (born in-zone, the most common STorre
// pattern) and in-zone cross_up/dip are kept. The range follows the filter, so
// editing the zone in the Mini App moves the subscription with it.
export function shouldSubscribeToTrades(token, cfg) {
  return token.mcUsd >= cfg.filter.mc_min_usd && token.mcUsd <= cfg.filter.mc_max_usd;
}

// Did the token just enter the MC zone? Returns the pattern or null.
export function zoneEntryPattern(token, cfg) {
  const { mc_min_usd: min, mc_max_usd: max } = cfg.filter;
  const mc = token.mcUsd, prev = token.prevMcUsd;
  if (mc < min || mc > max) return null;
  if (prev === null || prev === undefined) {
    // First observation already inside the zone: counts as a birth entry only when young.
    return Date.now() - token.createdAt < 120000 ? 'birth' : null;
  }
  if (prev < min) return 'cross_up';
  if (prev > max) return 'dip';
  return null; // already inside the zone, no fresh entry event
}

export function evaluateEntry(token, cfg, sizeSol = 0, now = Date.now(), opts = {}) {
  const reasons = [];
  if (token.migrated) reasons.push('already_migrated');
  const pattern = zoneEntryPattern(token, cfg);
  if (!pattern && !opts.relaxedPattern) reasons.push('not_entering_zone');
  if (token.devPct === null || token.devPct === undefined) reasons.push('dev_unknown');
  else if (token.devPct > cfg.filter.dev_max_pct) reasons.push(`dev_${token.devPct.toFixed(2)}pct`);
  // Liquidity: the bonding curve is the counterparty. Thin real reserves mean
  // our exit would crush the price or fail to fill at a sane level.
  if (token.realSolEst !== null && token.realSolEst !== undefined) {
    if (token.realSolEst < (cfg.filter.min_curve_liquidity_sol ?? 0)) reasons.push(`liquidity_low_${token.realSolEst.toFixed(2)}sol`);
    else if (sizeSol > 0 && (sizeSol / token.realSolEst) * 100 > (cfg.buy.max_position_pct_of_curve ?? 100)) reasons.push('position_too_big_for_curve');
  }
  // Wash trading / manipulation guard: our trigger IS trade activity, so fabricated
  // activity is the exact attack on this strategy. Real wash trading uses FEW wallets
  // generating MANY trades, or one wallet dominating the flow. (Normal scalpers both
  // buying and selling is NOT wash trading, so both-sides ratio alone is not used.)
  if (cfg.filter.wash_trading_guard && token.traderStats && token.tradeCount >= (cfg.filter.wash_min_trades ?? 40)) {
    const wallets = [...token.traderStats.values()];
    const unique = wallets.length;
    const topShare = Math.max(...wallets.map((w) => w.buys + w.sells)) / token.tradeCount;
    if (unique < (cfg.filter.wash_min_unique_wallets ?? 10)) reasons.push(`wash_few_wallets_${unique}`);
    else if (topShare > (cfg.filter.wash_max_top_trader_share ?? 0.5)) reasons.push(`wash_top_trader_${topShare.toFixed(2)}`);
  }
  // Global fee rule (FRESH LAUNCHES ONLY): the token's accumulated global fees
  // (total fees paid by all its traders, Birdeye-style) must reach at least
  // 1 SOL per $10k of market cap (ratio 1:10,000). A fast proxy for how much
  // bundled/sniped money rushed in, without holder or bubble-map checks.
  // One variable among others (narrative, holders, ...), not a standalone verdict.
  const ageSec = (now - token.createdAt) / 1000;
  if (ageSec <= (cfg.filter.global_fee_fresh_max_age_sec ?? 300)) {
    const required = (token.mcUsd / 10000) * (cfg.filter.global_fee_min_per_10k_mc ?? 1);
    if ((token.globalFeeSol ?? 0) < required) reasons.push(`global_fee_low_${(token.globalFeeSol ?? 0).toFixed(2)}/${required.toFixed(2)}`);
  }
  return { ok: reasons.length === 0, pattern, reasons };
}

export function activityOk(rate60, cfg) {
  return rate60 >= cfg.filter.activity_min_trades_per_60s;
}

// Exit decision for an open position. priceNow is USD per token (MC / 1e9 supply).
export function evaluateExit(position, priceNowUsd, rate30Now, cfg, now = Date.now()) {
  const pnlPct = ((priceNowUsd - position.entryPriceUsd) / position.entryPriceUsd) * 100;
  const holdSec = (now - position.openedAt) / 1000;
  if (pnlPct <= cfg.exit.stop_loss_pct) return { exit: true, reason: 'stop_loss', pnlPct };
  if (pnlPct >= cfg.exit.take_profit_pct) return { exit: true, reason: 'take_profit', pnlPct };
  if (holdSec >= cfg.exit.time_stop_sec) return { exit: true, reason: 'time_stop', pnlPct };
  if (cfg.exit.momentum_fade_exit && holdSec >= cfg.exit.min_hold_before_fade_sec) {
    if (rate30Now < cfg.exit.momentum_fade_ratio * position.entryRate30) {
      return { exit: true, reason: 'momentum_fade', pnlPct };
    }
  }
  return { exit: false, pnlPct };
}

export const priceFromMc = (mcUsd) => mcUsd / 1e9;

// While holding: if real curve reserves drain under the threshold, exit now.
export function liquidityDrain(token, cfg) {
  return token.realSolEst !== null && token.realSolEst !== undefined &&
    token.realSolEst < (cfg.exit.liquidity_drain_sol ?? 0);
}
