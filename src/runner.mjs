// Experiment runner: spawns headless `claude -p` arms in isolated workspaces,
// streams NDJSON events into a live status file, and records metrics per run.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { RUNS_DIR } from './config.mjs';

const SKIP_DIRS = new Set(['node_modules', '.git', '.cache', '.next', 'dist', '.venv', '__pycache__']);
const TEXT_EXT = new Set([
  '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.json', '.md', '.txt',
  '.svg', '.xml', '.yml', '.yaml', '.toml', '.py', '.sh', '.csv', '.sql', '.rb', '.go', '.rs',
]);

export function newTimestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function writeJsonAtomic(file, obj) {
  const tmp = `${file}.tmp-${process.pid}`;
  await fsp.writeFile(tmp, JSON.stringify(obj, null, 2));
  await fsp.rename(tmp, file);
}

async function walkFiles(dir, maxFiles) {
  const out = [];
  async function visit(abs, rel) {
    if (out.length >= maxFiles) return;
    let entries;
    try {
      entries = await fsp.readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= maxFiles) return;
      if (e.name.startsWith('.tmp-')) continue;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        await visit(path.join(abs, e.name), rel ? `${rel}/${e.name}` : e.name);
      } else if (e.isFile()) {
        const st = await fsp.stat(path.join(abs, e.name)).catch(() => null);
        if (!st) continue;
        out.push({ path: rel ? `${rel}/${e.name}` : e.name, size: st.size });
      }
    }
  }
  await visit(dir, '');
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

async function snapshotWorkspace(workspaceDir, snapshotCfg) {
  const files = await walkFiles(workspaceDir, snapshotCfg.maxFiles || 300);
  const limitBytes = (snapshotCfg.maxFileKB || 128) * 1024;
  const detailed = [];
  for (const f of files) {
    const ext = path.extname(f.path).toLowerCase();
    const item = { ...f };
    if (TEXT_EXT.has(ext) && f.size <= limitBytes) {
      try {
        item.content = await fsp.readFile(path.join(workspaceDir, f.path), 'utf8');
      } catch {
        /* unreadable, skip content */
      }
    }
    detailed.push(item);
  }
  return {
    count: files.length,
    bytes: files.reduce((s, f) => s + f.size, 0),
    hasIndexHtml: files.some((f) => /(^|\/)index\.html?$/i.test(f.path)),
    list: detailed,
  };
}

function summarizeToolInput(name, input) {
  if (!input || typeof input !== 'object') return '';
  const v =
    input.file_path || input.path || input.command || input.pattern || input.url || input.description || '';
  return String(v).replace(/\s+/g, ' ').trim();
}

function buildArgs(cfg, arm) {
  const args = ['-p', cfg.prompt, '--model', arm.model, '--output-format', 'stream-json', '--verbose', '--max-turns', String(cfg.maxTurns)];
  if (cfg.permissions === 'bypass') args.push('--dangerously-skip-permissions');
  else args.push('--permission-mode', cfg.permissions);
  args.push(...(cfg.claudeArgs || []), ...(arm.claudeArgs || []));
  return args;
}

function emptyRun(arm, rep) {
  return {
    key: `${arm.id}-r${rep}`,
    armId: arm.id,
    armLabel: arm.label,
    modelRequested: arm.model,
    rep,
    state: 'queued',
    startedAt: null,
    finishedAt: null,
    elapsedMs: 0,
    ttftMs: null,
    estTokens: 0,
    turns: 0,
    lastActivity: '',
    events: 0,
    error: null,
  };
}

function recordFromResult(base, result) {
  const u = result.usage || {};
  const apiMs = result.duration_api_ms ?? null;
  const outTok = u.output_tokens ?? 0;
  const modelsUsed = Object.entries(result.modelUsage || {}).map(([slot, m]) => ({
    slot,
    model: m.canonicalModel || slot,
    inputTokens: m.inputTokens ?? 0,
    outputTokens: m.outputTokens ?? 0,
    cacheReadTokens: m.cacheReadInputTokens ?? 0,
    cacheWriteTokens: m.cacheCreationInputTokens ?? 0,
    costUSD: m.costUSD ?? 0,
    speed: m.speed ?? null,
    provider: m.provider ?? null,
  }));
  return {
    ...base,
    state: 'done',
    ok: !result.is_error && result.subtype === 'success',
    stopReason: result.stop_reason || null,
    terminalReason: result.terminal_reason || null,
    isError: !!result.is_error,
    subtype: result.subtype || null,
    sessionId: result.session_id || null,
    numTurns: result.num_turns ?? null,
    wallMs: result.duration_ms ?? null,
    apiMs,
    ttftMs: result.ttft_ms ?? null,
    outputTokens: outTok,
    inputTokens: u.input_tokens ?? 0,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
    thinkingTokens: u.output_tokens_details?.thinking_tokens ?? 0,
    speed: u.speed ?? null,
    outputTokPerSec: apiMs && apiMs > 0 ? +(outTok / (apiMs / 1000)).toFixed(1) : null,
    totalCostUsd: result.total_cost_usd ?? null,
    modelsUsed,
    resultText: typeof result.result === 'string' ? result.result.slice(0, 4000) : '',
    subagentsSpawned: result.subagent_stats?.spawned ?? 0,
    permissionDenials: (result.permission_denials || []).length,
  };
}

/**
 * Run one arm/rep. Resolves with the completed record (never rejects).
 */
async function runOne(cfg, arm, rep, expDir, runsRoot, emit) {
  const runDir = path.join(expDir, `${arm.id}-r${rep}`);
  const workspaceDir = path.join(runDir, 'workspace');
  const streamPath = path.join(runDir, 'stream.jsonl');
  await fsp.mkdir(workspaceDir, { recursive: true });

  const live = emptyRun(arm, rep);
  live.state = 'running';
  live.startedAt = new Date().toISOString();
  const t0 = Date.now();
  emit(live);

  const args = buildArgs(cfg, arm);
  const stream = fs.createWriteStream(streamPath);
  let finalResult = null;
  let stderrTail = '';
  let timedOut = false;
  let spawnError = null;

  await new Promise((resolve) => {
    const child = spawn('claude', args, {
      cwd: workspaceDir,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const killTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }, cfg.timeoutSec * 1000);

    let buf = '';
    const handleLine = (line) => {
      if (!line.trim()) return;
      stream.write(line + '\n');
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      live.events++;
      live.elapsedMs = Date.now() - t0;
      if (ev.type === 'system' && ev.subtype === 'init') {
        live.resolvedModel = ev.model || null;
        live.lastActivity = 'session started';
        emit(live);
      } else if (ev.type === 'system' && typeof ev.estimated_tokens === 'number') {
        live.estTokens = ev.estimated_tokens;
        emit(live);
      } else if (ev.type === 'assistant' && ev.message) {
        const content = Array.isArray(ev.message.content) ? ev.message.content : [];
        const tool = content.find((c) => c.type === 'tool_use');
        const text = content.find((c) => c.type === 'text' && c.text);
        if (tool) {
          const detail = summarizeToolInput(tool.name, tool.input).split(workspaceDir + path.sep).join('');
          live.lastActivity = `${tool.name}${detail ? ` → ${detail.length > 60 ? `${detail.slice(0, 57)}…` : detail}` : ''}`;
        } else if (text) {
          const s = text.text.replace(/\s+/g, ' ').trim();
          live.lastActivity = s.length > 80 ? `${s.slice(0, 77)}…` : s;
        }
        if (ev.message.usage?.output_tokens) live.turns = (live.turns || 0) + 1;
        emit(live);
      } else if (ev.type === 'result') {
        finalResult = ev;
      }
    };

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        handleLine(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
      }
    });
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
    });
    child.on('error', (err) => {
      spawnError = err;
      resolve();
    });
    child.on('close', (code) => {
      clearTimeout(killTimer);
      if (buf.trim()) handleLine(buf);
      live.exitCode = code;
      resolve();
    });
  });

  stream.end();
  const finishedAt = new Date().toISOString();
  const wallMs = Date.now() - t0;
  const files = await snapshotWorkspace(workspaceDir, cfg.snapshot || {});

  let record;
  if (finalResult) {
    const failed = timedOut || !!finalResult.is_error || finalResult.subtype !== 'success' || finalResult.terminal_reason === 'api_error';
    record = {
      ...recordFromResult(live, finalResult),
      state: timedOut ? 'timeout' : failed ? 'error' : 'done',
      ok: !failed,
      wallMs: finalResult.duration_ms ?? wallMs,
      timedOut,
    };
    if (failed && !timedOut) record.error = `model call failed: ${String(finalResult.result || finalResult.subtype).slice(0, 400)}`;
  } else {
    record = {
      ...live,
      state: timedOut ? 'timeout' : 'error',
      ok: false,
      timedOut,
      wallMs,
      error: spawnError
        ? `spawn failed: ${spawnError.message}`
        : timedOut
          ? `timed out after ${cfg.timeoutSec}s`
          : `claude exited with code ${live.exitCode}${stderrTail ? `: ${stderrTail.trim().slice(-400)}` : ''}`,
    };
  }

  record.experiment = cfg.slug;
  record.experimentName = cfg.name;
  record.finishedAt = finishedAt;
  record.files = files;
  record.runDirRel = `${cfg.slug}/${path.basename(expDir)}/${arm.id}-r${rep}`;
  record.workspaceRel = `${record.runDirRel}/workspace`;
  record.streamRel = `${record.runDirRel}/stream.jsonl`;
  record.runsRoot = runsRoot;

  await writeJsonAtomic(path.join(runDir, 'run.json'), record);
  await fsp.appendFile(path.join(expDir, 'results.jsonl'), JSON.stringify(record) + '\n');
  live.state = record.state;
  live.finishedAt = finishedAt;
  live.elapsedMs = record.wallMs ?? wallMs;
  live.error = record.error || null;
  live.lastActivity = record.ok ? 'finished' : record.error || 'failed';
  emit(live);
  return record;
}

/**
 * Run a full experiment. Returns { slug, ts, expDir, results }.
 * onUpdate(status) is called whenever live state changes (throttled by caller needs).
 */
export async function runExperiment(cfg, { runsRoot = RUNS_DIR, onUpdate, ts: tsIn } = {}) {
  const ts = tsIn || newTimestamp();
  const expDir = path.join(runsRoot, cfg.slug, ts);
  await fsp.mkdir(expDir, { recursive: true });

  const expMeta = { ...cfg, ts, startedAt: new Date().toISOString() };
  await writeJsonAtomic(path.join(expDir, 'experiment.json'), expMeta);

  const status = {
    slug: cfg.slug,
    name: cfg.name,
    ts,
    state: 'running',
    startedAt: expMeta.startedAt,
    finishedAt: null,
    totalRuns: cfg.arms.length * cfg.reps,
    completedRuns: 0,
    runs: {},
  };
  for (const arm of cfg.arms) {
    for (let rep = 1; rep <= cfg.reps; rep++) {
      status.runs[`${arm.id}-r${rep}`] = emptyRun(arm, rep);
    }
  }

  const statusPath = path.join(expDir, 'status.json');
  let lastWrite = 0;
  let pending = null;
  const flush = async (force = false) => {
    const now = Date.now();
    if (!force && now - lastWrite < 250) {
      if (!pending) {
        pending = setTimeout(() => {
          pending = null;
          flush(true);
        }, 260);
      }
      return;
    }
    lastWrite = now;
    await writeJsonAtomic(statusPath, status).catch(() => {});
    if (onUpdate) onUpdate(status);
  };

  const emit = (live) => {
    status.runs[live.key] = { ...status.runs[live.key], ...live };
    flush(false);
  };

  const results = [];
  for (let rep = 1; rep <= cfg.reps; rep++) {
    const runRep = async (arm) => {
      const rec = await runOne(cfg, arm, rep, expDir, runsRoot, emit);
      results.push(rec);
      status.completedRuns++;
      await flush(true);
      return rec;
    };
    if (cfg.mode === 'parallel') {
      await Promise.all(cfg.arms.map(runRep));
    } else {
      for (const arm of cfg.arms) await runRep(arm);
    }
  }

  status.state = results.every((r) => r.ok) ? 'done' : 'done-with-errors';
  status.finishedAt = new Date().toISOString();
  await flush(true);
  await writeJsonAtomic(path.join(expDir, 'summary.json'), { slug: cfg.slug, ts, state: status.state, finishedAt: status.finishedAt, totalRuns: status.totalRuns });
  return { slug: cfg.slug, ts, expDir, results };
}
