import { loadState, saveState } from './logger.js';

// Risk accounting. There is NO automatic daily kill switch anymore — the user
// removed it on 2026-12-05 ("nanti aku sendiri yang menentukan kapan harus
// istirahat dari kekalahan"). The bot never stops itself for losses; the user
// stops it manually (Mini App Stop button / Ctrl+C / pm2 stop). This file now
// only tracks daily PnL/trades for the dashboard. The learning loop may never
// change risk behaviour at runtime.
export class RiskManager {
  constructor(cfg) { this.cfg = cfg; this.state = loadState(); this.rollDay(); }

  rollDay() {
    const today = new Date().toISOString().slice(0, 10);
    if (this.state.day !== today) {
      this.state.day = today;
      this.state.realizedPnlSolToday = 0;
      this.state.tradesToday = 0;
      saveState(this.state);
    }
  }

  canOpen(openPositions) {
    this.rollDay();
    if (openPositions >= this.cfg.capital.max_open_positions) return { ok: false, reason: 'max_positions' };
    return { ok: true };
  }

  recordClose(pnlSol) {
    this.rollDay();
    this.state.realizedPnlSolToday += pnlSol;
    this.state.tradesToday += 1;
    this.state.totalClosed += 1;
    saveState(this.state);
  }
}
