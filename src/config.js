import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const configPath = path.join(root, 'config.json');

const DEFAULTS = {
  exit: { momentum_fade_ratio: 0.4, min_hold_before_fade_sec: 20 },
  sim: { slippage_pct: 2 },
  miniapp: { port: 8787 },
};

let cached = null, mtime = 0;

export function loadConfig() {
  const st = fs.statSync(configPath);
  if (!cached || st.mtimeMs !== mtime) {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    cached = deepMerge(structuredClone(DEFAULTS), raw);
    mtime = st.mtimeMs;
  }
  return cached;
}

export function saveConfig(patch) {
  const cur = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const next = deepMerge(cur, patch);
  fs.writeFileSync(configPath, JSON.stringify(next, null, 2));
  cached = null;
  return loadConfig();
}

function deepMerge(base, over) {
  for (const [k, v] of Object.entries(over || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') deepMerge(base[k], v);
    else base[k] = v;
  }
  return base;
}

export const ROOT = root;
