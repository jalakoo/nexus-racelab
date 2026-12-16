// Read experiment results back from the runs directory.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export function listExperiments(runsRoot) {
  if (!fs.existsSync(runsRoot)) return [];
  const out = [];
  for (const slug of fs.readdirSync(runsRoot).sort().reverse()) {
    const slugDir = path.join(runsRoot, slug);
    if (!fs.statSync(slugDir).isDirectory()) continue;
    for (const ts of fs.readdirSync(slugDir).sort().reverse()) {
      const expDir = path.join(slugDir, ts);
      try {
        const experiment = JSON.parse(fs.readFileSync(path.join(expDir, 'experiment.json'), 'utf8'));
        const status = fs.existsSync(path.join(expDir, 'status.json'))
          ? JSON.parse(fs.readFileSync(path.join(expDir, 'status.json'), 'utf8'))
          : null;
        const summary = fs.existsSync(path.join(expDir, 'summary.json'))
          ? JSON.parse(fs.readFileSync(path.join(expDir, 'summary.json'), 'utf8'))
          : null;
        const results = readResultsJsonl(path.join(expDir, 'results.jsonl'));
        out.push({ slug, ts, expDir, experiment, status, summary, results });
      } catch {
        /* incomplete experiment dir, skip */
      }
    }
  }
  return out;
}

export function readResultsJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* partial line during a live append; skip */
    }
  }
  return out;
}

export function findExperiment(runsRoot, slug, ts) {
  const expDir = path.join(runsRoot, slug, ts);
  if (!fs.existsSync(expDir)) return null;
  const experiment = JSON.parse(fs.readFileSync(path.join(expDir, 'experiment.json'), 'utf8'));
  const status = fs.existsSync(path.join(expDir, 'status.json'))
    ? JSON.parse(fs.readFileSync(path.join(expDir, 'status.json'), 'utf8'))
    : null;
  const results = readResultsJsonl(path.join(expDir, 'results.jsonl'));
  return { slug, ts, expDir, experiment, status, results };
}

// ---- terminal reporting ----------------------------------------------------

const num = (v, digits = 0) => (v == null || Number.isNaN(v) ? '—' : v.toLocaleString('en-US', { maximumFractionDigits: digits }));

export function fmtDuration(ms) {
  if (ms == null) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, '0')}s`;
}

function median(xs) {
  const v = xs.filter((x) => x != null).sort((a, b) => a - b);
  if (!v.length) return null;
  return v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
}

export function armAggregates(records) {
  const byArm = new Map();
  for (const r of records) {
    if (!byArm.has(r.armId)) byArm.set(r.armId, { armId: r.armId, label: r.armLabel, model: r.modelRequested, runs: [] });
    byArm.get(r.armId).runs.push(r);
  }
  return [...byArm.values()].map((a) => {
    const ok = a.runs.filter((r) => r.ok);
    return {
      ...a,
      okCount: ok.length,
      wallMsMed: median(ok.map((r) => r.wallMs)),
      wallMsMin: ok.length ? Math.min(...ok.map((r) => r.wallMs)) : null,
      wallMsMax: ok.length ? Math.max(...ok.map((r) => r.wallMs)) : null,
      ttftMsMed: median(ok.map((r) => r.ttftMs)),
      apiMsMed: median(ok.map((r) => r.apiMs)),
      outputTokPerSecMed: median(ok.map((r) => r.outputTokPerSec)),
      outputTokensMed: median(ok.map((r) => r.outputTokens)),
      inputTokensMed: median(ok.map((r) => r.inputTokens)),
      costMed: median(ok.map((r) => r.totalCostUsd)),
      filesMed: median(ok.map((r) => r.files?.count ?? 0)),
      bytesMed: median(ok.map((r) => r.files?.bytes ?? 0)),
      modelsUsed: [...new Set(ok.flatMap((r) => (r.modelsUsed || []).map((m) => m.model)))],
    };
  });
}

export function renderReportTable(exp) {
  const agg = armAggregates(exp.results);
  if (!agg.length) return '(no completed runs)';
  const fastest = Math.min(...agg.map((a) => a.wallMsMed ?? Infinity));
  const header = ['arm', 'model(s) used', 'runs', 'wall time', 'ttft', 'out tok/s', 'out tok', 'in tok', 'est cost', 'files'];
  const rows = agg.map((a) => [
    `${a.label}${a.wallMsMed === fastest && a.okCount ? ' 🏆' : ''}`,
    a.modelsUsed.join(', ') || '—',
    `${a.okCount}/${a.runs.length}`,
    fmtDuration(a.wallMsMed),
    fmtDuration(a.ttftMsMed),
    a.outputTokPerSecMed ? num(a.outputTokPerSecMed, 1) : '—',
    num(a.outputTokensMed),
    num(a.inputTokensMed),
    a.costMed != null ? `$${a.costMed.toFixed(3)}` : '—',
    num(a.filesMed),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const line = (cells) => cells.map((c, i) => String(c).padEnd(widths[i])).join('  ');
  return [line(header), widths.map((w) => '─'.repeat(w)).join('  '), ...rows.map(line)].join('\n');
}
