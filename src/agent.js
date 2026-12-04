import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';
import { readClosedTrades, loadState, saveState } from './logger.js';
import { notify } from './notify.js';

// Learning loop. Reviews closed trades in batches and writes a lesson report.
// It never changes parameters by itself: proposals wait for the user's approval
// in the Mini App, then get shadow-tested before they can go live.
export class LearningAgent {
  constructor(cfg) { this.cfg = cfg; }

  async reviewIfDue() {
    const trades = readClosedTrades();
    const state = loadState();
    const since = trades.length - (state.lastReviewAtCount || 0);
    if (since < (this.cfg.learning.batch_size_trades || 100)) return null;
    const batch = trades.slice(state.lastReviewAtCount || 0);
    const report = buildReport(batch, trades);
    const dir = path.join(ROOT, 'data', 'reviews');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `review-${trades.length}.json`);
    fs.writeFileSync(file, JSON.stringify(report, null, 2));
    state.lastReviewAtCount = trades.length;
    saveState(state);
    await notify(`swift — review batch ${report.batchSize} trade selesai.\n` +
      `Win rate ${report.winRatePct}% | ekspektansi ${report.expectancyPct}%/trade | PnL ${report.totalPnlSol} SOL.\n` +
      `Usulan koreksi: ${report.proposals.length ? report.proposals.map((p) => p.text).join('; ') : 'tidak ada'}.\n` +
      `Detail di Mini App / file review-${trades.length}.json`);
    return report;
  }
}

function stats(ts) {
  if (!ts.length) return null;
  const wins = ts.filter((t) => t.pnlSol > 0);
  const pnlPct = ts.map((t) => t.pnlPct);
  return {
    n: ts.length,
    winRatePct: +(100 * wins.length / ts.length).toFixed(1),
    expectancyPct: +(pnlPct.reduce((a, b) => a + b, 0) / ts.length).toFixed(2),
    totalPnlSol: +ts.reduce((a, t) => a + t.pnlSol, 0).toFixed(4),
  };
}

function buildReport(batch, all) {
  const overall = stats(batch);
  const groups = {
    firstEntry: stats(batch.filter((t) => t.entryType === 'first')),
    reEntry: stats(batch.filter((t) => t.entryType === 'reentry')),
    mc3to5k: stats(batch.filter((t) => t.entryMcUsd < 5000)),
    mc5to10k: stats(batch.filter((t) => t.entryMcUsd >= 5000 && t.entryMcUsd < 10000)),
    mc10to15k: stats(batch.filter((t) => t.entryMcUsd >= 10000)),
    birth: stats(batch.filter((t) => t.pattern === 'birth')),
    dip: stats(batch.filter((t) => t.pattern === 'dip')),
    charonSignaled: stats(batch.filter((t) => t.charonSignaled)),
    charonPlain: stats(batch.filter((t) => !t.charonSignaled)),
    jupiterTrending: stats(batch.filter((t) => t.jupiterTrending)),
  };
  const proposals = [];
  // Evidence rule: only propose when a subgroup has n>=30 and clearly diverges.
  if (groups.charonSignaled && groups.charonPlain && groups.charonSignaled.n >= 30 &&
      groups.charonSignaled.expectancyPct > groups.charonPlain.expectancyPct + 2) {
    proposals.push({ key: 'require_charon_signal', text: 'Entry bersinyal Charon jelas lebih baik dari yang tanpa sinyal pada batch ini — usulkan aktifkan filter wajib sinyal Charon (uji shadow dulu)' });
  }
  if (groups.reEntry && groups.firstEntry && groups.reEntry.n >= 30 &&
      groups.reEntry.expectancyPct < groups.firstEntry.expectancyPct - 2) {
    proposals.push({ key: 're_entry_off', text: 'Re-entry terbukti lebih buruk dari entry pertama pada batch ini — usulkan RE_ENTRY=false (uji shadow dulu)' });
  }
  if (groups.mc10to15k && groups.mc10to15k.n >= 30 && groups.mc10to15k.expectancyPct < 0) {
    proposals.push({ key: 'mc_cap_10k', text: 'Band MC $10–15 rb negatif pada batch ini — usulkan batas atas zona diturunkan ke $10 rb (uji shadow dulu)' });
  }
  return {
    at: new Date().toISOString(), batchSize: batch.length,
    winRatePct: overall.winRatePct, expectancyPct: overall.expectancyPct,
    totalPnlSol: overall.totalPnlSol, groups, proposals,
    note: 'Usulan tidak diterapkan otomatis. Perlu persetujuan user, lalu uji shadow.',
  };
}
