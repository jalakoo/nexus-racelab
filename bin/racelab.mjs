#!/usr/bin/env node
// RaceLab CLI — A/B testing rig for coding agents on Fireworks Nexus.
//
//   racelab init [name]      create an example experiment config
//   racelab run <config>     run an experiment (live terminal progress + report)
//   racelab list             list past experiments
//   racelab report <slug>    print the comparison table for an experiment
//   racelab serve [--port]   start the dashboard

import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ROOT, RUNS_DIR, EXAMPLES_DIR, CONFIGS_DIR, loadConfigFile } from '../src/config.mjs';
import { runExperiment } from '../src/runner.mjs';
import { listExperiments, findExperiment, renderReportTable, fmtDuration } from '../src/results.mjs';
import { createServer } from '../src/server.mjs';

const [cmd, ...rest] = process.argv.slice(2);

const help = () => {
  console.log(`RaceLab — same prompt, different models, head-to-head.

Usage:
  racelab init [name]        write an example experiment config to ./<name>.json
  racelab run <config.json>  run an experiment: race arms, print live progress + report
  racelab list               list experiments in runs/
  racelab report <slug> [ts] print the comparison table for an experiment
  racelab serve [--port N]   serve the dashboard (default http://127.0.0.1:4173)

Arms run \`claude -p\` headless in isolated workspaces under runs/, one per
arm × repetition, through your current Nexus routing. Only --model differs.
`);
};

try {
  switch (cmd) {
    case 'init': {
      const name = rest[0] || 'my-experiment';
      const example = fs.readdirSync(EXAMPLES_DIR).find((f) => f.endsWith('.json'));
      const cfg = JSON.parse(fs.readFileSync(path.join(EXAMPLES_DIR, example), 'utf8'));
      cfg.name = name;
      const out = path.resolve(`${name.replace(/\.json$/, '')}.json`);
      fs.writeFileSync(out, JSON.stringify(cfg, null, 2));
      console.log(`Wrote ${out} — edit it, then: racelab run ${path.basename(out)}`);
      break;
    }

    case 'run': {
      const file = rest[0];
      if (!file) {
        help();
        process.exit(1);
      }
      const cfg = loadConfigFile(file);
      console.log(`🏁 RaceLab: "${cfg.name}" — ${cfg.arms.length} arms × ${cfg.reps} rep(s), mode=${cfg.mode}`);
      console.log(`   arms: ${cfg.arms.map((a) => `${a.label} (${a.model})`).join('  vs  ')}\n`);
      let lastLines = new Map();
      const onUpdate = (status) => {
        for (const r of Object.values(status.runs)) {
          const sig = `${r.state}|${r.lastActivity || ''}`;
          if (lastLines.get(r.key) !== sig) {
            lastLines.set(r.key, sig);
            const line = `  ${r.state.padEnd(7)} ${(r.armLabel || '').padEnd(18).slice(0, 18)} ${fmtDuration(r.elapsedMs).padStart(7)}  ${r.lastActivity || ''}`;
            process.stdout.write(`${line.slice(0, process.stdout.columns - 2 || 120)}\n`);
          }
        }
      };
      const { ts } = await runExperiment(cfg, { onUpdate });
      console.log('\n' + '─'.repeat(72));
      const exp = findExperiment(RUNS_DIR, cfg.slug, ts);
      console.log(renderReportTable(exp));
      console.log('─'.repeat(72));
      console.log(`Artifacts: runs/${cfg.slug}/${ts}/  — dashboard: racelab serve`);
      break;
    }

    case 'list': {
      const list = listExperiments(RUNS_DIR);
      if (!list.length) {
        console.log('No experiments yet. Try: racelab run examples/clock.json');
        break;
      }
      for (const e of list) {
        const okCount = e.results.filter((r) => r.ok).length;
        console.log(`${e.slug}/${e.ts}  "${e.experiment.name}"  ${e.status?.state || 'done'}  ${okCount}/${e.results.length} runs ok`);
      }
      break;
    }

    case 'report': {
      const slug = rest[0];
      if (!slug) {
        help();
        process.exit(1);
      }
      const ts = rest[1];
      const list = listExperiments(RUNS_DIR).filter((e) => e.slug === slug && (!ts || e.ts === ts));
      if (!list.length) {
        console.log(`No experiment found for "${slug}"${ts ? ` @ ${ts}` : ''}`);
        process.exit(1);
      }
      const exp = list[0];
      console.log(`"${exp.experiment.name}" — runs/${exp.slug}/${exp.ts}\n`);
      console.log(renderReportTable(exp));
      break;
    }

    case 'serve': {
      const portFlag = rest.indexOf('--port');
      const port = portFlag >= 0 ? Number(rest[portFlag + 1]) || 4173 : 4173;
      const server = createServer({ runsRoot: RUNS_DIR });
      server.listen(port, '127.0.0.1', () => {
        console.log(`🏁 RaceLab dashboard → http://127.0.0.1:${port}`);
        console.log('   (bound to localhost only)');
      });
      break;
    }

    default:
      help();
      if (cmd) process.exit(1);
  }
} catch (e) {
  console.error(e.message || e);
  process.exit(1);
}
