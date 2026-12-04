import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';

const dataDir = path.join(ROOT, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const tradesPath = path.join(dataDir, 'trades.jsonl');
const eventsPath = path.join(dataDir, 'events.jsonl');
const statePath = path.join(dataDir, 'state.json');

export function logEvent(type, payload) {
  fs.appendFileSync(eventsPath, JSON.stringify({ ts: new Date().toISOString(), type, ...payload }) + '\n');
}

export function logClosedTrade(trade) {
  fs.appendFileSync(tradesPath, JSON.stringify(trade) + '\n');
}

export function readClosedTrades() {
  if (!fs.existsSync(tradesPath)) return [];
  return fs.readFileSync(tradesPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

export function loadState() {
  if (fs.existsSync(statePath)) { try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { /* fall through */ } }
  return { day: null, realizedPnlSolToday: 0, tradesToday: 0, totalClosed: 0, lastReviewAtCount: 0, killSwitchTripped: false };
}

export function saveState(s) { fs.writeFileSync(statePath, JSON.stringify(s, null, 2)); }
