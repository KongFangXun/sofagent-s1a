<p align="center"><img src="./sofagent.png" alt="sofagent-s1a logo" width="120" /></p>

# sofagent-s1a

One SQLite file that turns "when" into task rows and gates every handoff: trigger plane, task ledger, gate pipeline,
local storage. [中文](README_CN.md)

## 1. What this is

S1A itself is implemented here — not a handbook or model repo (sibling repos). It ships a trigger plane turning "when"
into task rows, a compressed-audit-trail task ledger, a gate pipeline to `self_answer / local / escalate / ask`, and
local storage keeping every claim traceable to a row: one machine, one SQLite file, no services. Judgement items come
from S1M; SEAL checks that schema and stamps. Also plugin/ (TS, `npm run build`) and skill/.

## 2. Quickstart

Needs Node >= 22 and `better-sqlite3`. From the repo root:
```sh
npm ci && npm link
s1a seed
```
`seed` builds a throwaway DB with demo task `seed-task-1` and sample criteria, and prints the `home` / `criteria` paths:
```sh
S1A_HOME=<home> S1A_CRITERIA_DIR=<criteria> \
  s1a gate run --task seed-task-1 --input "seed: please review this request"
```
A hit prints `criterion unregistered`, then `state=provisional` / `verdict=abstain` (unsigned ⇒ `ask → awaiting_human`).
Persistent: `s1a migrate` with `S1A_HOME` set (unset ⇒ `./.s1a`); `s1a doctor` checks all tables. New tasks come from
`s1a task ensure` or `s1a trigger tick` (no `s1a task create`). Exit codes: `0` pass or handoff (`ask`/`rate-limited`) ·
`2` blocked, vetoed, import conflict, gate runtime error.

### Runtime variables

| Variable | Role |
|---|---|
| `S1A_HOME` | ledger directory (`s1a.db`, `breaker.json`, `ratelimit.json`, `triggers.json`); unset ⇒ `./.s1a` |
| `S1A_CRITERIA_DIR` | criteria directory read by the gate loader, `export` and `doctor` |
| `S1A_ACTIONS_DIR` | action declarations (`*.json`) read by the pre-gate (`workshop` writes here) |
| `S1A_GATE_PROVIDER` | decider provider name (`self`, `stub`, or a remote provider; default `stub`) |
| `S1A_GATE_CRITERIA` · `S1A_GATE_OBJECTS` · `S1A_GATE_THRESHOLDS` | egress-gate three input paths: criteria dir, sensitive objects JSON, threshold table JSON (unset ⇒ fail-closed) |
| `S1A_GATE_SEAL_BIN` · `S1A_GATE_SEAL_CWD` · `S1A_GATE_SEAL_SERVE` | egress-gate SEAL trail binary, trail cwd, persistent seal channel (`0/off/false` off; default on); `S1A_GATE_SEAL_BIN` is also a prerequisite for selftest A9 and full `npm test` (see §4) |
| `S1A_GATE_PORT` · `S1A_GATE_URL` · `S1A_GATE_JUDGE` | egress-gate service/client port (1..65535), client URL (overrides `127.0.0.1:PORT`), judge provider (`self`/`remote`/`stub`, default `self`) |
| `S1A_GATE_TP_ENABLED` · `S1A_GATE_TP_BASE_URL` · `S1A_GATE_TP_API_KEY` | egress-gate third-party tier config: `=1` enables, endpoint base URL, API key |
| `S1A_GATE_SHADOW` | `=1` shadow mode: a non-`local` route is executed as `local` and a `shadow-override` event is recorded |
| `S1A_DECIDER_URL` · `S1A_DECIDER_KEY` · `S1A_DECIDER_MODEL` | remote decider endpoint (https only, `Authorization: Bearer`, System One protocol), key and model name (default `Intern-Decision-4B`) |
| `S1A_M3_AUTHORIZED` | `=1` authorises the remote decider; unset ⇒ remote calls are refused |
| `S1A_DECIDER_CMD` · `S1A_DECIDER_WEIGHTS` · `S1A_DECIDER_CLI` | `self` provider: command line (whole argv, no shell), weights file, legacy script path |
| `S1A_DECIDER_CHAIN` | comma-separated fallback chain (`self,<cmd>,<cmd>`); each hop bumps `hops` by one |
| `S1A_DECIDER_TIMEOUT_MS` · `S1A_DECIDER_TIMEOUT_MEMORY_MS` · `S1A_DECIDER_CMD_MEMORY` | `S1A_DECIDER_TIMEOUT_MS` per-request timeout: `self` default 2000 ms (integer 1..600000; invalid warns on stderr and falls back to 2000), `remote` default 5000 ms (digits only 1..600000; invalid silently falls back to 5000); `S1A_DECIDER_TIMEOUT_MEMORY_MS` is `memory-rank` only and falls back to valid `S1A_DECIDER_TIMEOUT_MS` then 2000 ms when unset (unset `S1A_DECIDER_CMD_MEMORY` ⇒ `rule-only`) |
| `S1A_GRAY_PCT` · `S1A_SANITIZE` · `S1A_TENANT_ID` | criterion candidate/current version-selection gray bucket 0–100 · `=off` refuses egress (no sanitize pipeline, so no third-party tier may open) · tenant for `s1a sanitize` reverse lookup (empty ⇒ rc=2) |
| `S1A_SEAL_CLI` · `S1A_STUB_DIST` | SEAL CLI path probed by `s1a test --group C` (`seal-probe`) · stub distribution for `--provider stub` (`{"dist":[p,1-p]}` or a choice map) |
| `S1A_BENCH_QUESTIONS` | JSONL question set for `s1a bench`; required even for `--provider stub` |
| `S1A_STUB_MAP` · `S1A_CANARY_FAKE` · `S1A_CANARY_LEAK` · `S1A_TEST_BREAK` | test seams only (`selftest` / `NODE_ENV=test`): per-criterion stub map, canary watermark, env-leak sentinel, single-assertion fault injection |
| `S1A_EXPORT_SIGN_KEY` · `S1A_EXPORT_VERIFY_KEY` · `S1A_EXPORT_ALLOW_UNSIGNED` | bundle trust, see §4 |
| `S1A_TARGET_URL` · `S1A_TARGET_BODY` · `S1A_TARGET_KEY` | internal to the child process `deciders/remote.js` spawns; set by the parent, not user configuration |

## 3. Family

[sofagent](https://github.com/KongFangXun/sofagent) · [s1a](https://github.com/KongFangXun/sofagent-s1a) ·
[seal](https://github.com/KongFangXun/sofagent-seal) · [s1m](https://github.com/KongFangXun/sofagent-s1m) ·
[ratchet](https://github.com/KongFangXun/sofagent-ratchet) · [fdeing](https://github.com/KongFangXun/sofagent-fdeing).
S1A = S1M + SEAL; FDEing is the methodology, RATCHET the driver — neither is a summand.
Names and scope: [`FAMILY.md`](https://github.com/KongFangXun/sofagent/blob/main/FAMILY.md).

## 4. Next steps

- Ledger (same `S1A_HOME` and `S1A_CRITERIA_DIR` as seed): `s1a export --tenant t-seed --to /tmp/bundle`
  `s1a import --from /tmp/bundle` · `s1a replay --all` · preconditions & limits: [changelog](changelog/v1/v1.0.0.md) §3.
- Tests: `npm test` is the full acceptance chain with external SEAL assertions (A9 / C5); build sibling `sofagent-seal`
  first — steps in [CONTRIBUTING.md](CONTRIBUTING.md) §4. Maintainers: [AGENTS.md](AGENTS.md).

MITNC-1.1 licensed (source-available, not OSI open source); see `LICENSE` and `PATENTS`.
