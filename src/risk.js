import { loadState, saveState } from './logger.js';

// Hard guardrails. The learning loop may never change these values at runtime.
export class RiskManager {
  constructor(cfg) { this.cfg = cfg; this.state = loadState(); this.rollDay(); }

  rollDay() {
    const today = new Date().toISOString().slice(0, 10);
    if (this.state.day !== today) {
      this.state.day = today;
      this.state.realizedPnlSolToday = 0;
      this.state.tradesToday = 0;
      this.state.killSwitchTripped = false;
      saveState(this.state);
    }
  }

  get killSwitchTripped() { this.rollDay(); return this.state.killSwitchTripped; }

  canOpen(openPositions) {
    this.rollDay();
    if (this.state.killSwitchTripped) return { ok: false, reason: 'kill_switch' };
    if (openPositions >= this.cfg.capital.max_open_positions) return { ok: false, reason: 'max_positions' };
    return { ok: true };
  }

  recordClose(pnlSol) {
    this.rollDay();
    this.state.realizedPnlSolToday += pnlSol;
    this.state.tradesToday += 1;
    this.state.totalClosed += 1;
    if (this.state.realizedPnlSolToday <= this.cfg.risk.daily_kill_switch_sol) {
      this.state.killSwitchTripped = true;
    }
    saveState(this.state);
    return this.state.killSwitchTripped;
  }
}
