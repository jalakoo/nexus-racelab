// Experiment config: loading, defaults and validation.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const RUNS_DIR = path.join(ROOT, 'runs');
export const EXAMPLES_DIR = path.join(ROOT, 'examples');
export const CONFIGS_DIR = path.join(ROOT, 'experiments');

export const DEFAULTS = {
  reps: 1,
  maxTurns: 40,
  timeoutSec: 300,
  mode: 'parallel', // 'parallel' = arms race at once, 'serial' = one after another
  permissions: 'bypass', // 'bypass' | 'acceptEdits' | 'default'
  snapshot: { maxFileKB: 128, maxFiles: 300 },
  claudeArgs: [],
};

export function slugify(s) {
  return String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'experiment';
}

export function validateConfig(raw, { baseDir = ROOT } = {}) {
  const errors = [];
  if (!raw || typeof raw !== 'object') throw new Error('Config must be a JSON object');

  const cfg = { ...DEFAULTS, ...raw };

  if (!cfg.name || typeof cfg.name !== 'string') errors.push('"name" is required');
  cfg.slug = slugify(cfg.name || 'experiment');

  // Prompt: inline string or promptFile (resolved relative to config file / project root)
  if (cfg.promptFile) {
    const p = path.isAbsolute(cfg.promptFile) ? cfg.promptFile : path.resolve(baseDir, cfg.promptFile);
    if (!fs.existsSync(p)) errors.push(`promptFile not found: ${p}`);
    else cfg.prompt = fs.readFileSync(p, 'utf8').trim();
  }
  if (!cfg.prompt || typeof cfg.prompt !== 'string' || !cfg.prompt.trim()) {
    errors.push('"prompt" (or "promptFile") is required');
  }

  if (!Array.isArray(cfg.arms) || cfg.arms.length < 2) {
    errors.push('"arms" must list at least 2 contenders');
  } else {
    const seen = new Set();
    cfg.arms = cfg.arms.map((a, i) => {
      const arm = typeof a === 'string' ? { model: a } : { ...a };
      arm.model = String(arm.model || '').trim();
      if (!arm.model) errors.push(`arms[${i}].model is required`);
      arm.id = slugify(arm.id || arm.label || arm.model || `arm-${i + 1}`);
      if (seen.has(arm.id)) errors.push(`duplicate arm id "${arm.id}"`);
      seen.add(arm.id);
      arm.label = arm.label || arm.model;
      arm.claudeArgs = Array.isArray(arm.claudeArgs) ? arm.claudeArgs : [];
      return arm;
    });
  }

  cfg.reps = Number(cfg.reps) || 1;
  cfg.maxTurns = Number(cfg.maxTurns) || DEFAULTS.maxTurns;
  cfg.timeoutSec = Number(cfg.timeoutSec) || DEFAULTS.timeoutSec;
  if (!['parallel', 'serial'].includes(cfg.mode)) errors.push('"mode" must be "parallel" or "serial"');
  if (!['bypass', 'acceptEdits', 'default'].includes(cfg.permissions)) {
    errors.push('"permissions" must be "bypass", "acceptEdits" or "default"');
  }
  if (errors.length) {
    const err = new Error(`Invalid experiment config:\n  - ${errors.join('\n  - ')}`);
    err.errors = errors;
    throw err;
  }
  return cfg;
}

export function loadConfigFile(file) {
  const abs = path.resolve(file);
  const raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
  return validateConfig(raw, { baseDir: path.dirname(abs) });
}

export function listDirJson(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => {
      const p = path.join(dir, f);
      try {
        return { file: f, path: p, config: JSON.parse(fs.readFileSync(p, 'utf8')) };
      } catch (e) {
        return { file: f, path: p, error: e.message };
      }
    });
}
