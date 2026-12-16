# 🏁 RaceLab

**Same prompt, different models, head-to-head.**

RaceLab is an A/B testing framework and dashboard for coding agents. Pick a starting
prompt, pick two or more models, and race them in isolated workspaces — then compare
speed, tokens, cost, the models each run actually used, and the projects they built,
side by side.

Arms run headless `claude -p` through your current [Fireworks Nexus](https://docs.fireworks.ai/nexus)
routing — only `--model` differs between contenders. Zero npm dependencies.

![RaceLab results overview](docs/screenshots/results-overview.jpg)

## Table of Contents

- [Why RaceLab](#why-racelab)
- [Screenshots](#screenshots)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [The dashboard](#the-dashboard)
- [Experiment config](#experiment-config)
- [Model IDs](#model-ids)
- [CLI reference](#cli-reference)
- [What gets recorded](#what-gets-recorded)
- [HTTP API](#http-api)
- [Fair racing tips](#fair-racing-tips)
- [Security and privacy notes](#security-and-privacy-notes)
- [Project layout](#project-layout)
- [License](#license)
- [Acknowledgements](#acknowledgements)

## Why RaceLab

Benchmarks usually reduce a model to a single score. RaceLab answers the practical
question a developer actually asks — *"which model setting should I use to build
this?"* — by running the same prompt end to end and showing you:

- **Speed** — wall time, time-to-first-token, output tokens per second
- **Model selection** — which model each slot *actually* served (e.g. what Nexus Auto
  routed to), straight from Claude Code's `modelUsage` telemetry
- **Cost** — per-run token usage and estimated cost
- **Output** — every file each arm produced, with live playable previews when an arm
  builds an `index.html`

It was built for the [Fireworks Ultra-fast Buildathon](https://ultra-fast-buildathon.fireworks.ai/)
(December 2026).

## Screenshots

| Live race view | Results: tiles, comparison table, charts |
|---|---|
| ![Live race](docs/screenshots/live-race.jpg) | ![Charts](docs/screenshots/charts.jpg) |

| Artifacts — every arm's project, rendered live | Experiment builder |
|---|---|
| ![Clocks side by side](docs/screenshots/artifacts-clocks.jpg) | ![Builder](docs/screenshots/builder.jpg) |

| Three arms, three playable Snake games |
|---|
| ![Snake race](docs/screenshots/artifacts-snake.jpg) |

## How it works

For each **arm × repetition**, RaceLab:

1. Creates an isolated workspace at
   `runs/<experiment>/<timestamp>/<arm>-r<rep>/workspace/`
2. Runs
   `claude -p "<your prompt>" --model <arm model> --output-format stream-json --verbose`
   with permission checks bypassed *inside that workspace only*
3. Streams every event into `stream.jsonl` and updates a live `status.json` as the
   run progresses
4. Snapshots every file the arm produced when it finishes
5. Extracts metrics from Claude Code's own result telemetry: `duration_ms`,
   `duration_api_ms`, `ttft_ms`, token usage (input / output / cache), per-model
   usage, estimated cost, turns, and stop reason
6. Appends one record per run to `results.jsonl` and writes a per-run `run.json`

`parallel` mode launches all arms at once (a race); `serial` mode runs them one after
another for cleaner timings. Repetitions run in rounds.

## Requirements

- **Node.js 18+** (no dependencies to install)
- **Claude Code CLI** (`claude`) on your `PATH`
- **Fireworks Nexus** routing enabled for Claude Code (`nexus claude on`) — or any
  routing/model ids your `claude` setup accepts
- macOS, Linux, or WSL (the runner spawns `claude` and reads its JSON event stream)

Verify your setup:

```bash
claude --version
nexus claude status          # provider, base URL, model mapping
node --version
```

## Quick start

```bash
# 1. Start the dashboard → http://127.0.0.1:4173
node bin/racelab.mjs serve

# 2. Or race from the terminal
node bin/racelab.mjs run examples/clock.json
```

The dashboard opens with the builder ready: set a prompt, add arms, and hit
**🏁 Start race**. Watch the live lanes, then land on the results page automatically.

Other useful entry points:

```bash
node bin/racelab.mjs init my-experiment    # write a starter config to ./my-experiment.json
node bin/racelab.mjs list                  # list past experiments in runs/
node bin/racelab.mjs report analog-clock   # print the comparison table for an experiment
```

## The dashboard

Served at `http://127.0.0.1:4173` (bound to localhost only).

- **Sidebar** — past experiments (click to open results) and configs (examples plus
  anything you saved; click to load into the builder)
- **Builder** — prompt, arms (label + model id), repetitions, max turns, timeout,
  parallel vs serial, permissions. Save configs to `experiments/`
- **Live race** — one lane per arm: ticking elapsed clock, current tool activity,
  resolved model, token estimate, turn count. Polls every 1.4s and switches to
  results when the race ends
- **Results**
  - **Stat tiles** — winner (fastest median), speed advantage (×), runs completed,
    total output tokens and estimated cost
  - **Comparison table** — medians across reps for every metric
  - **Charts** — wall time, time to first token, output speed, output tokens,
    estimated cost (one color per arm, value at the bar tip, hover for details)
  - **Model selection** — per run, which model each slot actually served and the
    token mix, from Claude Code's `modelUsage`
  - **Artifacts** — every arm's `index.html` rendered live in a sandboxed iframe,
    side by side, with an *open ↗* link to the raw file
  - **Runs table** — every run with state, models used, tokens, speed, and links to
    its preview and raw event stream

## Experiment config

A config is a plain JSON file. Both the CLI and the dashboard builder use the same
shape.

```json
{
  "name": "analog-clock",
  "prompt": "Create exactly one file: index.html …",
  "arms": [
    { "id": "nexus-auto", "label": "Nexus Auto", "model": "auto" },
    { "id": "sonnet", "label": "Claude Sonnet 5.5", "model": "sonnet" }
  ],
  "reps": 1,
  "maxTurns": 40,
  "timeoutSec": 240,
  "mode": "parallel",
  "permissions": "bypass",
  "snapshot": { "maxFileKB": 128, "maxFiles": 300 },
  "claudeArgs": []
}
```

| Field | Default | Notes |
|---|---|---|
| `name` | required | Experiment name; slugified into the `runs/` folder name |
| `prompt` / `promptFile` | required | Inline prompt, or a path to a text file |
| `arms` | required, ≥ 2 | Each `{ id?, label?, model, claudeArgs? }`; `id` is derived from the label if omitted |
| `reps` | `1` | Repetitions per arm; results show medians |
| `maxTurns` | `40` | Passed to `claude --max-turns` |
| `timeoutSec` | `300` | Hard kill per run; recorded as `timeout` |
| `mode` | `"parallel"` | `"parallel"` (arms race at once) or `"serial"` (one at a time) |
| `permissions` | `"bypass"` | `"bypass"` → `--dangerously-skip-permissions` inside the throwaway workspace; `"acceptEdits"` / `"default"` map to `--permission-mode` |
| `snapshot.maxFileKB` | `128` | Text files up to this size are captured into `run.json` |
| `snapshot.maxFiles` | `300` | Cap on files walked per workspace |
| `claudeArgs` | `[]` | Extra flags passed to every arm (an arm can add its own) |

Two ready-to-race examples live in [`examples/`](examples/):

- [`clock.json`](examples/clock.json) — Nexus Auto vs Claude Sonnet 5.5, one page
- [`snake.json`](examples/snake.json) — Nexus Auto vs Haiku vs Sonnet, a full game

## Model IDs

Arms accept any model id your routing resolves. On a Nexus plan, useful ids include:

| id | what it is |
|---|---|
| `auto` | **Nexus Auto** — the smart router, picks a model per turn (watch the Model selection panel to see its choices) |
| `nexus`, `firerouter` | the other Nexus router tiers |
| `opus`, `sonnet`, `haiku` | Claude models through Fireworks (resolve to `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`) |

Plans differ: some include open-weight Fireworks models (e.g. `glm-fast-latest`),
others don't. Test an id cheaply before adding it as an arm:

```bash
claude -p "reply ok" --model <id> --output-format json --max-turns 1
```

An arm that hits a model-access error is recorded as `error` with the provider's
message — the race continues and the other arms still report.

## CLI reference

```
racelab init [name]        write an example experiment config to ./<name>.json
racelab run <config.json>  run an experiment: race arms, print live progress + report
racelab list               list experiments in runs/
racelab report <slug> [ts] print the comparison table for an experiment
racelab serve [--port N]   serve the dashboard (default http://127.0.0.1:4173)
```

`racelab run` prints one line per state change and finishes with a table like:

```
arm                model(s) used      runs  wall time  ttft   out tok/s  out tok  in tok  est cost  files
─────────────────  ─────────────────  ────  ─────────  ─────  ─────────  ───────  ──────  ────────  ─────
Nexus Auto 🏆      auto               1/1   21.2s      16.4s  1,120.8    22,076   52,977  $0.659    1
Claude Sonnet 5.5  claude-sonnet-5-5  1/1   24.1s      20.9s  164        3,703    3       $0.230    1
```

## What gets recorded

Each experiment directory `runs/<experiment>/<timestamp>/` contains:

| file | contents |
|---|---|
| `experiment.json` | the exact config that ran (reproducible) |
| `status.json` | live race state, rewritten as events stream in |
| `results.jsonl` | one JSON record per completed run |
| `summary.json` | final state and timestamps |
| `<arm>-r<n>/workspace/` | the project that arm built |
| `<arm>-r<n>/stream.jsonl` | raw Claude Code event stream |
| `<arm>-r<n>/run.json` | that run's full record, including file snapshot contents |

A run record includes: `state` (`done` / `error` / `timeout`), `ok`, `wallMs`,
`apiMs`, `ttftMs`, `outputTokens`, `inputTokens`, `cacheReadTokens`,
`cacheWriteTokens`, `outputTokPerSec`, `totalCostUsd`, `numTurns`, `speed`,
`modelsUsed[]` (per-slot model, token mix, cost), `files` (count, bytes, list with
text contents), `resultText`, `sessionId`, and paths to its artifacts.

`runs/` and `experiments/` are gitignored — race output is local data.

## HTTP API

The dashboard server is a plain `node:http` server. Everything the UI does is
available over JSON:

| Method & path | Purpose |
|---|---|
| `GET /api/experiments` | list experiments (with live `active` pointer) |
| `GET /api/experiments/:slug/:ts` | one experiment: config, status, results |
| `GET /api/active` | current race status, if any |
| `POST /api/run` | start an experiment — body is `{ "config": {…} }` or a bare config object |
| `GET /api/configs` | examples + saved configs |
| `POST /api/configs` | save a config to `experiments/` — body `{ "file"?, "config": {…} }` |
| `GET /preview/:slug/:ts/:runDir/:path` | raw file produced by an arm (used by previews) |

Only one experiment runs at a time (`409` if one is in progress).

## Fair racing tips

- `reps: 3` (or more) with medians is the honest benchmark — single runs are noisy
- `serial` mode removes contention if you want the cleanest timings; `parallel`
  is the race and the spectacle
- Keep prompts self-contained and deterministic: ask for a single `index.html` so
  every arm produces a directly comparable, previewable artifact
- Tell arms not to run commands or open browsers unless the task needs it, so you
  measure model speed rather than tool-loop length
- Costs come from Claude Code's `total_cost_usd` (Anthropic list prices, not
  Fireworks rates) — use them as a relative signal between arms

## Security and privacy notes

- The dashboard binds to `127.0.0.1` only. Do not expose it on a network — there is
  no auth, and it serves files from `runs/`
- `permissions: "bypass"` skips permission prompts **inside each arm's throwaway
  workspace**. Your own settings are never modified; routing comes from your
  existing Nexus / Claude Code configuration
- Preview iframes are sandboxed (`allow-scripts allow-same-origin`)
- No telemetry, no analytics, no external network calls beyond the model calls made
  by `claude`

## Project layout

```
bin/racelab.mjs      CLI: init / run / list / report / serve
src/config.mjs       config loading, defaults, validation
src/runner.mjs       experiment orchestration, claude spawning, metrics, snapshots
src/results.mjs      results reading, aggregation, terminal report
src/server.mjs       dashboard server + JSON API (node:http, no deps)
dashboard/index.html the dashboard (single file, no build step)
examples/            ready-to-race experiment configs
docs/screenshots/    README images
runs/                output (gitignored)
```

## License

[MIT](LICENSE)

## Acknowledgements

Built for the [Fireworks Ultra-fast Buildathon](https://ultra-fast-buildathon.fireworks.ai/)
using [Fireworks Nexus](https://docs.fireworks.ai/nexus) and Claude Code.
