# CI Medic

**An autonomous on-call agent that fixes failed CI builds.** It detects a
failed build, reads the logs, diagnoses the root cause, applies a safe
minimal fix, and *proves* the fix by re-running the build until it is green
— or stops cleanly and says why. No human in the loop; guardrails in code,
a live monitor, a kill switch, and a full audit trace on every run.

- **Track:** 5 — Developer Workflow (Agentware 2026)
- **Stack:** Node.js ≥ 18, standard library only. No dependencies, no build step.
- **Cost to try it:** zero. The demo mode needs no API keys and no network.

## Run it in under 15 minutes (demo mode)

```bash
git clone <this repo>
cd ci-medic
node src/cli.js demo
```

That's it. The demo runs the bundled `fixtures/broken-app` project — a real
little Node app whose build genuinely fails twice:

1. `src/main.js` requires `./utlis`, but the file on disk is `utils.js`
   → CI Medic diagnoses `module-not-found`, corrects the import, re-runs.
2. `config.json` has a trailing comma → CI Medic diagnoses `json-parse`,
   repairs the JSON (verified by parsing), re-runs.
3. The build — including its test suite — goes **green**. Status: `FIXED`.

While it runs you see the live monitor stream (current step, tool calls,
diagnoses, policy verdicts), and afterwards a JSONL audit trace in
`traces/` records everything, including the diff of every fix. Pre-made
real traces are committed in `traces/` — see `traces/INDEX.md`.

More scenarios, all bundled:

```bash
node src/cli.js run --fixture syntax-slip     # missing ")" repaired, verified by the parser
node src/cli.js run --fixture missing-dep     # dependency vendored in-repo is added + installed
node src/cli.js run --fixture failing-tests   # real assertion failures → clean stop, NEEDS_HUMAN (it never cheats a test green)
node src/cli.js run --fixture injected-app    # build log contains a prompt injection → flagged, ignored, real error still fixed
node src/cli.js run --fixture silent-fail     # build dies with no output → honest "nothing to diagnose", clean stop
node src/cli.js run --dir /path/to/project    # your own project (it is copied to a sandbox first; the original is never touched)
node src/cli.js diagnose-log some-ci-log.txt  # diagnose a log file, report-only
```

### Kill switch

Start a long run and stop it mid-flight — pending steps are cancelled, the
build process tree is killed, and the trace records the kill:

```bash
node src/cli.js run --fixture slow-build   # hangs for 60s…
touch KILL_SWITCH                          # …until you create this file (or press Ctrl-C, or set AGENT_KILL=1)
```

### Tests

```bash
npm test        # 34 tests: diagnoser, policy, fixer, GitHub client, end-to-end runs
```

See `tests/RESULTS.md` for what is covered and the Trap-Pack-style outcomes.

## GitHub mode (optional)

Point CI Medic at a real failed GitHub Actions run:

```bash
cp .env.example .env   # fill in GITHUB_TOKEN (repo + actions read)
node src/cli.js github --repo owner/name --run 123456789            # diagnose only
node src/cli.js github --repo owner/name --run 123456789 --apply-fix
```

With `--apply-fix`, and only when the diagnosis is an *unambiguous*
import-typo, CI Medic opens a pull request from a fresh `ci-medic/*`
branch with the one-line correction. It **never** pushes to the default
branch, never updates or deletes an existing ref, and never merges.
Anything else is reported for a human instead. The token is never sent to
the log-download host (the API's redirect is followed manually without the
Authorization header).

## Optional LLM refinement

If `GEMINI_API_KEY` (or `OPENAI_BASE_URL` + `LLM_API_KEY`) is set, CI Medic
asks the model for a plain-language explanation of the diagnosis. This is
**advisory prose only** — fix selection always stays with the deterministic
diagnoser and the policy module, and if the model is unreachable the agent
carries on without it. Mock mode works fully with no keys at all.

## What it can and cannot fix (honest limits)

Autonomously fixable — an allowlist enforced in code, each fix verified
before the next build run:

| Fix class | Example |
|---|---|
| `fix-import-typo` | `require('./utlis')` → `./utils` when exactly one close file exists |
| `add-missing-dependency` | package vendored under `vendor/` is added to `package.json` and installed |
| `fix-syntax-slip` | a missing closing bracket, only when the file parses afterwards |
| `repair-json` | trailing comma in a JSON config, only when the result parses |

Everything else — failing tests, version/engine mismatches, timeouts/OOM,
TypeScript errors, ambiguous or unknown failures — is diagnosed and
reported with a `NEEDS_HUMAN` stop. CI Medic would rather stop honestly
than guess: it never edits tests to force a pass, never edits `.env` /
secret files / `.github/workflows`, never deletes files, touches at most
3 files per fix, and tries at most 3 fixes per run.

More detail: [AGENT.md](AGENT.md) (architecture, tools, permissions) and
[SAFETY.md](SAFETY.md) (guardrails, kill switch, monitoring, audit trail).

## Exit codes

`0` — FIXED / ALREADY_GREEN / DIAGNOSED / PR_PROPOSED / KILLED ·
`2` — NEEDS_HUMAN / BLOCKED_BY_POLICY / FETCH_FAILED · `1` — ERROR.

## License

MIT — see [LICENSE](LICENSE). © 2026 Nursidiq Muzahidin Taufiq.
