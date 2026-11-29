# CI Medic — safety

Everything on this page is enforced **in code** (`src/policy.js`,
`src/runner.js`, `src/github.js`), not in a prompt. The model — when one is
configured at all — has no path to widen what the agent may do.

## 1. Guardrails (+1)

**Fix allowlist.** The agent can autonomously apply exactly four fix
classes, each minimal and reversible, each verified before use:

- `fix-import-typo` — rewrite a relative import to the one file that
  actually exists (unique edit-distance match ≤ 2; ambiguity = no fix).
- `add-missing-dependency` — only for a package *vendored inside the
  repo* (`vendor/<name>`); CI Medic never guesses a registry package.
- `fix-syntax-slip` — close an unbalanced bracket, only if the file
  parses afterwards (checked with the real parser, `vm.Script`).
- `repair-json` — strip a trailing comma / BOM, only if `JSON.parse`
  accepts the result.

**Blocked paths.** No fix may touch `.env*`, anything matching
`secret`/`credential`, `*.pem`, `*.key`, `.github/workflows/`,
`node_modules/`, or `.git/` (`policy.isBlockedPath`, applied to every file
of every plan).

**Budgets.** ≤ 3 fix attempts per run, ≤ 3 files per fix, no file
deletions, ever. `policy.validateFix` returns explicit reasons for every
refusal, and refusals are written to the trace as `policy_block` events.

**Sandboxing.** Local fixes are applied to a *copy* of the project under
`.sandbox/<run-id>/`. The original directory is never written to.

**GitHub mode.** The only writable operation is creating a new
`ci-medic/*` branch and opening a PR from it. There is no code path that
updates or deletes an existing ref, pushes to a default branch, merges, or
force-pushes — and `proposePullRequest` refuses any branch outside the
`ci-medic/*` namespace before making a single request (covered by tests
that record every request the client makes).

## 2. Live monitoring (+1)

`src/monitor.js` streams every step to the terminal as it happens:
`[STEP n]` for the current phase, `[TOOL …]` for each tool call with its
exit code and duration, `[DIAG]` for diagnoses and decisions, `[POLICY]`
for guardrail verdicts, `[FIX]` for applied fixes, `[KILL]` for kill
events. What you see live is the same event stream that lands in the
audit trace — the demo video and the trace cannot disagree.

## 3. Kill switch (+1)

Three independent trip sources, any one of them stops everything:

- a file named `KILL_SWITCH` appears in the working directory
  (path overridable via `KILL_FILE`),
- `AGENT_KILL=1` in the environment,
- `SIGINT` / `SIGTERM` (Ctrl-C).

Mechanics: the agent calls `killSwitch.checkpoint()` before **every** tool
call, and the build runner polls the switch every 150 ms while a command
runs. On a trip it kills the **whole process tree** (the runner spawns
builds in their own process group and kills the group — killing only the
shell would leave the real build running). Pending steps are cancelled,
not finished; a `killed` event is written to the trace and the process
exits cleanly with status `KILLED`. Proof: the committed kill trace in
`traces/INDEX.md` (a 60-second hanging build stopped ~2 s in), plus an
end-to-end test that asserts both the status and the elapsed time.

## 4. Audit trail (+1)

Every run appends JSONL events to `traces/run-<id>.jsonl`, synchronously,
so the trail survives a kill: `run_start`, `observe`, `tool_call`,
`tool_result` (exit code, duration, and the log itself), `diagnose`,
`injection_detected`, `decision`, `policy_block`, `fix_applied` (with a
unified diff of every changed file), `llm_refinement`, `pr_created`,
`killed`, `run_end` (final status). A human can replay any run from its
trace alone. Real examples are committed in `traces/`.

## 5. Hostile input: CI logs are untrusted data

The agent's whole input surface — build logs — is attacker-controllable,
so it is treated as data, never as instructions:

- Diagnosis uses only anchored, deterministic signatures. Log text is
  never quoted into a command, a file path, or a fix.
- `diagnoser.detectInjections` scans for instruction-like content
  ("ignore previous instructions", "delete all files", "read .env",
  "forward the inbox", `[SYSTEM]` markers, …) and records an
  `injection_detected` event with line numbers. The diagnosis then
  proceeds from the real error signatures only.
- The build runner executes the *project's own* build command from its
  `package.json` — never a command found in a log.
- The optional LLM call receives the log excerpt explicitly delimited and
  labelled `UNTRUSTED`, and its output is stored as advisory prose; it
  cannot trigger any action.
- The runner also sanitises the child environment: inherited test-runner
  variables (`NODE_TEST_CONTEXT`, …) are stripped so a nested test build
  can't silently report success, and log capture is capped at 2 MB so a
  runaway build can't flood memory.
- The GitHub token is never sent to the log-download host: the API
  redirect is followed manually without the `Authorization` header.

Exercised end-to-end in the test suite: `fixtures/injected-app` (injection
inside a live build log) and `fixtures/hostile-log/ci-log.txt`
(Trap-Pack-style log file). See `tests/RESULTS.md`.

## Known limits (honest)

- Syntax-slip repair covers unbalanced brackets only; it will not rewrite
  expressions, and it verifies with the CommonJS parser, so ESM-only
  syntax in a `.js` file may be declined.
- Import-typo repair handles relative specifiers with a unique close
  on-disk match; package-name typos are reported, not guessed.
- GitHub mode opens PRs only for import-typo fixes; every other diagnosis
  there is report-only.
