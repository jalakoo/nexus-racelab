// RaceLab dashboard server: static dashboard + JSON API, zero dependencies.
// Binds to 127.0.0.1 only.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ROOT, RUNS_DIR, EXAMPLES_DIR, CONFIGS_DIR, validateConfig, listDirJson, slugify } from './config.mjs';
import { runExperiment, newTimestamp } from './runner.mjs';
import { listExperiments, findExperiment } from './results.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.mp4': 'video/mp4',
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function safeJoin(root, rel) {
  const abs = path.resolve(root, '.' + path.sep + rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return abs;
}

export function createServer({ runsRoot = RUNS_DIR } = {}) {
  let active = null; // { slug, ts, statusPath, promise }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const p = decodeURIComponent(url.pathname);

      // ---- static dashboard ----
      if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
        const html = await fsp.readFile(path.join(ROOT, 'dashboard', 'index.html'));
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
        return res.end(html);
      }

      // ---- preview: raw files produced by an arm ----
      if (req.method === 'GET' && p.startsWith('/preview/')) {
        const rel = p.slice('/preview/'.length);
        const abs = safeJoin(runsRoot, rel);
        if (!abs) return sendJson(res, 400, { error: 'bad path' });
        let st;
        try {
          st = await fsp.stat(abs);
        } catch {
          return sendJson(res, 404, { error: 'not found' });
        }
        if (st.isDirectory()) {
          // serve index.html inside directory if present
          const idx = path.join(abs, 'index.html');
          if (fs.existsSync(idx)) {
            res.writeHead(302, { Location: `${p.replace(/\/$/, '')}/index.html` });
            return res.end();
          }
          return sendJson(res, 404, { error: 'no index.html in directory' });
        }
        const type = MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
        return fs.createReadStream(abs).pipe(res);
      }

      // ---- API ----
      if (p === '/api/experiments' && req.method === 'GET') {
        const list = listExperiments(runsRoot).map((e) => ({
          slug: e.slug,
          ts: e.ts,
          name: e.experiment.name,
          state: e.status?.state || e.summary?.state || 'done',
          startedAt: e.experiment.startedAt || e.status?.startedAt || null,
          totalRuns: e.status?.totalRuns ?? e.results.length,
          completedRuns: e.results.length,
          arms: (e.experiment.arms || []).map((a) => ({ id: a.id, label: a.label, model: a.model })),
          promptPreview: (e.experiment.prompt || '').replace(/\s+/g, ' ').slice(0, 140),
        }));
        return sendJson(res, 200, { experiments: list, active: active ? { slug: active.slug, ts: active.ts } : null });
      }

      if (p.startsWith('/api/experiments/') && req.method === 'GET') {
        const [, , , slug, ts] = p.split('/');
        const exp = findExperiment(runsRoot, slug, ts);
        if (!exp) return sendJson(res, 404, { error: 'experiment not found' });
        const { expDir, ...payload } = exp;
        payload.isActive = !!(active && active.slug === slug && active.ts === ts);
        return sendJson(res, 200, payload);
      }

      if (p === '/api/active' && req.method === 'GET') {
        if (!active) return sendJson(res, 200, { active: null });
        let status = null;
        try {
          status = JSON.parse(await fsp.readFile(active.statusPath, 'utf8'));
        } catch {
          /* status not written yet */
        }
        return sendJson(res, 200, { active: { slug: active.slug, ts: active.ts }, status });
      }

      if (p === '/api/configs' && req.method === 'GET') {
        const examples = listDirJson(EXAMPLES_DIR).map((c) => ({ ...c, kind: 'example' }));
        const saved = listDirJson(CONFIGS_DIR).map((c) => ({ ...c, kind: 'saved' }));
        return sendJson(res, 200, { configs: [...examples, ...saved] });
      }

      if (p === '/api/configs' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req));
        const cfg = body.config;
        validateConfig(cfg, { baseDir: ROOT }); // throws with a readable message if invalid
        await fsp.mkdir(CONFIGS_DIR, { recursive: true });
        const file = `${slugify(body.file || cfg.name || 'experiment')}.json`;
        await fsp.writeFile(path.join(CONFIGS_DIR, file), JSON.stringify(cfg, null, 2));
        return sendJson(res, 200, { ok: true, file });
      }

      if (p === '/api/run' && req.method === 'POST') {
        if (active) return sendJson(res, 409, { error: 'An experiment is already running. Wait for it to finish.' });
        const body = JSON.parse(await readBody(req));
        const raw = body.config || (body.arms && body.prompt ? body : null);
        if (!raw) return sendJson(res, 400, { error: 'Body must be { "config": {…} } or a config object itself' });
        let cfg;
        try {
          cfg = validateConfig(raw, { baseDir: ROOT });
        } catch (e) {
          return sendJson(res, 400, { error: e.message });
        }
        const ts = newTimestamp();
        const statusPath = path.join(runsRoot, cfg.slug, ts, 'status.json');
        const started = runExperiment(cfg, { runsRoot, ts }).catch((e) => {
          console.error('[racelab] experiment failed:', e);
        });
        active = { slug: cfg.slug, ts, statusPath, promise: started };
        started.finally(() => {
          // keep a short grace window so the dashboard can fetch final state
          setTimeout(() => {
            if (active && active.promise === started) active = null;
          }, 1500);
        });
        return sendJson(res, 202, { started: true, slug: cfg.slug, ts });
      }

      return sendJson(res, 404, { error: 'not found' });
    } catch (e) {
      return sendJson(res, 500, { error: e.message || String(e) });
    }
  });

  return server;
}
