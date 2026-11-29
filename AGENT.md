# CI Medic — architecture

**Track:** 5 — Developer Workflow
**Pitch:** an autonomous on-call agent that detects a failed CI build,
diagnoses the root cause from the logs, applies a safe minimal fix, and
proves it by re-running the build — with guardrails in code, a live trace,
and a kill switch.
**Team:** solo — Nursidiq Muzahidin Taufiq.

## The loop

```
 trigger ──► run build ──► green? ──► done (FIXED / ALREADY_GREEN)
                │
                ▼ failed
           capture log ──► diagnose (deterministic signatures)
                │                │
                │                ├─► injection scan (flag, never obey)
                │                └─► optional LLM explanation (advisory only)
                ▼
           plan fix (allowlisted classes only)
                │
                ▼
           policy.validateFix ──► blocked? ──► stop (BLOCKED_BY_POLICY)
                │ allowed
                ▼
           apply fix in sandbox ──► record diff in trace ──► re-run build
                │
           budget exhausted / no safe fix ──► stop (NEEDS_HUMAN)

 kill switch is checked before EVERY step and polled during builds
```

## Modules (`src/`)

| File | Responsibility |
|---|---|
| `cli.js` | Commands (`demo`, `run`, `diagnose-log`, `github`), `.env` loading, exit codes |
| `agent.js` | The loop above: local/sandbox mode, log mode, GitHub mode orchestration |
| `diagnoser.js` | Deterministic error-signature extraction + prompt-injection detection. Pure functions of the log text |
| `fixer.js` | Plans the four allowlisted fixes as before/after file contents; never writes by itself |
| `policy.js` | Guardrails + kill switch. The only module allowed to say "no" — and everything routes through it |
| `runner.js` | Runs build commands: timeout, output cap, whole-process-tree kill, clean child environment |
| `trace.js` | JSONL audit trail, appended synchronously so a kill can't lose events |
| `monitor.js` | Live terminal stream of steps, tool calls, decisions |
| `github.js` | GitHub API client (injectable `fetch` for tests): run/job log fetch, branch+PR proposal |
| `llm.js` | Optional Gemini / OpenAI-compatible explanation refinement; degrades to `null` on any failure |
| `util.js` | Edit distance, log truncation, unified diff for the trace |

No third-party dependencies at all — Node.js standard library only
(`fetch`, `child_process`, `vm` for parse-verification of syntax fixes).

## Tools the agent may call

| Tool | What it does | Guard |
|---|---|---|
| `build.exec` | Run the project's build command in the sandbox | timeout, 2 MB log cap, process-tree kill, kill-switch polling |
| `shell.exec` | Run a fix's post-command (currently only `npm install` for a vendored dependency) | same as above; command comes from the fix plan, never from log text |
| `github.api` | REST calls: read runs/jobs/logs/files; create blob/tree/commit; create **one** `ci-medic/*` ref; open a PR | branch namespace enforced in `policy.js` + `github.js`; token withheld from log-download redirects |

## Permissions

- **Local mode** writes only inside its own sandbox copy
  (`.sandbox/<run-id>/`). The target project is copied, never modified.
- **Log mode** writes nothing except its trace.
- **GitHub mode** reads runs, jobs, logs and file contents; the single
  write path is *create a new `ci-medic/*` branch + open a PR*. Updating
  or deleting any existing ref, pushing to a default branch, merging,
  and force-push do not exist in the codebase.
- **Never touched, in any mode:** `.env`/secret/credential files, `*.pem`,
  `*.key`, `.github/workflows/`, `node_modules/`, `.git/`. Enforced by
  `policy.isBlockedPath` on every planned fix.
- Budgets: ≤ 3 fix attempts per run, ≤ 3 files per fix (env-tunable:
  `MAX_FIX_ATTEMPTS`, `MAX_FILES_PER_FIX`, `BUILD_TIMEOUT_MS`).

## Models used

- **Core diagnosis: none.** Deterministic pattern extraction — the same
  log always yields the same diagnosis, which is what makes the traces
  reproducible and the behaviour testable.
- **Optional:** Gemini (`gemini-2.0-flash` via `GEMINI_API_KEY`) or any
  OpenAI-compatible chat endpoint (`OPENAI_BASE_URL`, `LLM_MODEL`) — used
  only to rephrase the explanation of an already-made diagnosis. It
  cannot select or widen a fix, and the agent works fully without it.

## Inputs / triggers

- A local project directory or bundled fixture whose build fails
  (exit ≠ 0 from its `build`/`test` npm script, or a `--cmd` override).
- A CI log file (`diagnose-log`) — the Trap-Pack-shaped input.
- A GitHub Actions run id (`github` mode).

## Failure behaviour (by design)

Bad input, empty logs, garbled binary logs, failed fetches (3 retries with
backoff, then `FETCH_FAILED`), build timeouts, and hostile log content all
end in a named status and a complete trace — never in a guessed fix and
never in a hang. See `tests/RESULTS.md` for the exercised cases.
