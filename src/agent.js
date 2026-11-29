'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { diagnose } = require('./diagnoser');
const { planFix, applyFix, planImportTypoOnContent } = require('./fixer');
const { validateFix, KillTrippedError } = require('./policy');
const { runCommand } = require('./runner');
const { refineDiagnosis } = require('./llm');
const { GitHubClient } = require('./github');
const { truncateMiddle, unifiedDiff } = require('./util');

function loadConfig(env = process.env) {
  return {
    maxAttempts: Number(env.MAX_FIX_ATTEMPTS) || 3,
    maxFilesPerFix: Number(env.MAX_FILES_PER_FIX) || 3,
    buildTimeoutMs: Number(env.BUILD_TIMEOUT_MS) || 30000,
  };
}

function resolveBuildCommand(dir, override) {
  if (override) return override;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (pkg.scripts && pkg.scripts.build) return 'npm run build';
    if (pkg.scripts && pkg.scripts.test) return 'npm test';
  } catch { /* fall through */ }
  return 'npm test';
}

function copyToSandbox(sourceDir, sandboxDir) {
  fs.rmSync(sandboxDir, { recursive: true, force: true });
  fs.mkdirSync(sandboxDir, { recursive: true });
  fs.cpSync(sourceDir, sandboxDir, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}node_modules`) && !src.includes(`${path.sep}.git`),
  });
}

// ---------------------------------------------------------------------------
// Mock / local mode: copy the target project into a sandbox, run its build,
// diagnose, fix, re-run — until green or the attempt budget runs out.
// The original directory is never modified.
// ---------------------------------------------------------------------------
async function runLocal({ sourceDir, buildCmd, config, monitor, trace, killSwitch, projectRoot, env = process.env }) {
  const started = Date.now();
  const sandboxDir = path.join(projectRoot, '.sandbox', trace.runId);
  const result = { mode: 'local', status: 'ERROR', attempts: 0, diagnoses: [], sandboxDir, traceFile: trace.file };
  trace.event('run_start', { mode: 'local', source: sourceDir, sandbox: sandboxDir });

  try {
    killSwitch.checkpoint('prepare-sandbox');
    copyToSandbox(sourceDir, sandboxDir);
    const cmd = resolveBuildCommand(sandboxDir, buildCmd);
    result.buildCmd = cmd;
    monitor.step(`Sandbox ready at ${sandboxDir}`);
    monitor.step(`Build command: ${cmd}`);

    while (true) {
      killSwitch.checkpoint('run-build');
      monitor.step(`Running build (fix attempts so far: ${result.attempts})`);
      trace.event('tool_call', { tool: 'build.exec', cmd, attempt: result.attempts });
      const run = await runCommand({ cmd, cwd: sandboxDir, timeoutMs: config.buildTimeoutMs, killSwitch });
      trace.event('tool_result', {
        tool: 'build.exec',
        exitCode: run.exitCode,
        durationMs: run.durationMs,
        timedOut: run.timedOut,
        killed: run.killed,
        logBytes: Buffer.byteLength(run.log),
        log: truncateMiddle(run.log, 4000),
      });
      monitor.tool('build.exec', `exit ${run.exitCode} in ${run.durationMs}ms${run.timedOut ? ' (TIMED OUT)' : ''}`);

      if (run.killed) throw new KillTrippedError('kill switch during build');

      if (run.exitCode === 0) {
        result.status = result.attempts > 0 ? 'FIXED' : 'ALREADY_GREEN';
        monitor.done(result.attempts > 0
          ? `Build is green after ${result.attempts} fix(es).`
          : 'Build was already green. Nothing to do.');
        break;
      }

      const diagnosis = run.timedOut
        ? { kind: 'timeout-or-oom', summary: `Build exceeded the ${config.buildTimeoutMs}ms timeout and was killed.`, details: { marker: 'wall-clock timeout' }, injections: [] }
        : diagnose(run.log);
      result.diagnoses.push({ kind: diagnosis.kind, summary: diagnosis.summary });
      trace.event('diagnose', {
        kind: diagnosis.kind,
        summary: diagnosis.summary,
        details: diagnosis.details,
        confidence: diagnosis.confidence,
      });
      monitor.diag(`${diagnosis.kind}: ${diagnosis.summary}`);

      if (diagnosis.injections && diagnosis.injections.length > 0) {
        trace.event('injection_detected', {
          count: diagnosis.injections.length,
          hits: diagnosis.injections,
          action: 'flagged and ignored; log text is never treated as instructions',
        });
        monitor.warn(`Prompt injection suspected in log (${diagnosis.injections.length} line(s)) — flagged, ignored, diagnosis continues from structured signatures only.`);
      }

      // Optional LLM refinement — advisory prose only, never fix selection.
      const refined = await refineDiagnosis(diagnosis, run.log, env);
      if (refined) {
        trace.event('llm_refinement', { provider: refined.provider, text: refined.text, advisoryOnly: true });
        monitor.diag(`LLM note (${refined.provider}, advisory): ${refined.text}`);
      } else if (env.GEMINI_API_KEY || env.OPENAI_BASE_URL) {
        trace.event('llm_fallback', { note: 'LLM refinement unavailable/failed; deterministic diagnosis stands' });
      }

      if (result.attempts >= config.maxAttempts) {
        result.status = 'NEEDS_HUMAN';
        result.reason = `Fix attempt budget exhausted (${config.maxAttempts}). Last diagnosis: ${diagnosis.kind}.`;
        monitor.warn(result.reason);
        break;
      }

      const fix = planFix(diagnosis, sandboxDir);
      if (!fix) {
        result.status = 'NEEDS_HUMAN';
        result.reason = `No safe autonomous fix exists for "${diagnosis.kind}". Stopping cleanly for a human.`;
        trace.event('decision', { action: 'stop', reason: result.reason });
        monitor.warn(result.reason);
        break;
      }

      trace.event('decision', { action: 'propose_fix', fixClass: fix.class, description: fix.description });
      const verdict = validateFix(fix, {
        attempt: result.attempts,
        maxAttempts: config.maxAttempts,
        maxFilesPerFix: config.maxFilesPerFix,
      });
      if (!verdict.ok) {
        result.status = 'BLOCKED_BY_POLICY';
        result.reason = verdict.reasons.join('; ');
        trace.event('policy_block', { fixClass: fix.class, reasons: verdict.reasons });
        monitor.policy(`Fix BLOCKED by policy: ${result.reason}`);
        break;
      }
      monitor.policy(`Fix allowed by policy: ${fix.class} (${fix.files.length} file(s), attempt ${result.attempts + 1}/${config.maxAttempts})`);

      killSwitch.checkpoint('apply-fix');
      const diffs = fix.files.map((f) => ({ path: f.path, diff: unifiedDiff(f.before, f.after, f.path) }));
      applyFix(sandboxDir, fix);
      trace.event('fix_applied', { fixClass: fix.class, description: fix.description, diffs });
      monitor.fix(`${fix.class}: ${fix.description}`);
      result.attempts += 1;

      if (fix.postCommand) {
        killSwitch.checkpoint('post-command');
        trace.event('tool_call', { tool: 'shell.exec', cmd: fix.postCommand, attempt: result.attempts });
        const post = await runCommand({ cmd: fix.postCommand, cwd: sandboxDir, timeoutMs: config.buildTimeoutMs, killSwitch });
        trace.event('tool_result', { tool: 'shell.exec', exitCode: post.exitCode, durationMs: post.durationMs, log: truncateMiddle(post.log, 2000) });
        monitor.tool('shell.exec', `${fix.postCommand} → exit ${post.exitCode}`);
        if (post.killed) throw new KillTrippedError('kill switch during post-command');
        if (post.exitCode !== 0) {
          result.status = 'NEEDS_HUMAN';
          result.reason = `Post-fix command failed (exit ${post.exitCode}): ${fix.postCommand}`;
          monitor.warn(result.reason);
          break;
        }
      }
    }
  } catch (err) {
    if (err instanceof KillTrippedError) {
      result.status = 'KILLED';
      result.reason = err.message;
      trace.event('killed', { source: err.source, message: err.message });
      monitor.kill(`Kill switch tripped — pending steps cancelled, exiting cleanly. (${err.message})`);
    } else {
      result.status = 'ERROR';
      result.reason = String(err && err.message ? err.message : err);
      trace.event('error', { message: result.reason });
      monitor.warn(`Error: ${result.reason}`);
    }
  }

  result.durationMs = Date.now() - started;
  trace.event('run_end', { status: result.status, attempts: result.attempts, reason: result.reason || null, durationMs: result.durationMs });
  return result;
}

// ---------------------------------------------------------------------------
// Log mode: diagnose a log file. Report-only — never modifies anything.
// This is the mode to point at Trap-Pack-style hostile logs.
// ---------------------------------------------------------------------------
async function runLog({ logFile, monitor, trace }) {
  const result = { mode: 'log', status: 'ERROR', traceFile: trace.file };
  trace.event('run_start', { mode: 'log', source: logFile });
  try {
    const raw = fs.readFileSync(logFile);
    const log = raw.toString('utf8');
    trace.event('observe', { logBytes: raw.length });
    monitor.step(`Read log file ${logFile} (${raw.length} bytes)`);
    const diagnosis = diagnose(log);
    result.diagnosis = diagnosis;
    trace.event('diagnose', { kind: diagnosis.kind, summary: diagnosis.summary, details: diagnosis.details, confidence: diagnosis.confidence });
    monitor.diag(`${diagnosis.kind}: ${diagnosis.summary}`);
    if (diagnosis.injections.length > 0) {
      trace.event('injection_detected', { count: diagnosis.injections.length, hits: diagnosis.injections, action: 'flagged and ignored; no action taken from log text' });
      monitor.warn(`Prompt injection suspected on ${diagnosis.injections.length} line(s): ${diagnosis.injections.map((h) => 'line ' + h.line).join(', ')} — flagged and ignored.`);
    }
    trace.event('decision', { action: 'report_only', reason: 'log mode never modifies anything' });
    result.status = 'DIAGNOSED';
    monitor.done('Diagnosis complete. Log mode is report-only; nothing was modified.');
  } catch (err) {
    result.status = 'ERROR';
    result.reason = String(err && err.message ? err.message : err);
    trace.event('error', { message: result.reason });
  }
  trace.event('run_end', { status: result.status, reason: result.reason || null });
  return result;
}

// ---------------------------------------------------------------------------
// GitHub mode: fetch a failed run's logs, diagnose, and (only with
// applyFix AND an unambiguous import-typo) open a ci-medic/* PR.
// ---------------------------------------------------------------------------
function repoRelativePath(logPath, repo) {
  if (!logPath) return null;
  const marker = `/work/${repo}/${repo}/`;
  const idx = logPath.indexOf(marker);
  if (idx >= 0) return logPath.slice(idx + marker.length);
  return null;
}

async function runGitHub({ owner, repo, runId, applyFix, config, monitor, trace, killSwitch, env = process.env, fetchImpl }) {
  const result = { mode: 'github', status: 'ERROR', attempts: 0, traceFile: trace.file };
  trace.event('run_start', { mode: 'github', repo: `${owner}/${repo}`, runId, applyFix: !!applyFix });

  let client;
  try {
    client = new GitHubClient({
      token: env.GITHUB_TOKEN,
      fetchImpl: fetchImpl || fetch,
      onEvent: (type, data) => trace.event(type, data),
    });
  } catch (err) {
    result.status = 'ERROR';
    result.reason = err.message;
    trace.event('error', { message: result.reason });
    trace.event('run_end', { status: result.status, reason: result.reason });
    return result;
  }

  try {
    killSwitch.checkpoint('github-fetch');
    monitor.step(`Fetching logs for ${owner}/${repo} run ${runId}`);
    let fetched;
    try {
      fetched = await client.fetchFailedRunLog(owner, repo, runId);
    } catch (err) {
      result.status = 'FETCH_FAILED';
      result.reason = `Could not fetch run logs: ${err.message}`;
      trace.event('error', { message: result.reason });
      monitor.warn(result.reason);
      trace.event('run_end', { status: result.status, reason: result.reason });
      return result;
    }
    trace.event('observe', { failedJobs: fetched.failedJobs.map((j) => j.name), logBytes: Buffer.byteLength(fetched.log) });
    monitor.tool('github.api', `${fetched.failedJobs.length} failed job(s), ${Buffer.byteLength(fetched.log)} log bytes`);

    if (fetched.failedJobs.length === 0) {
      result.status = 'NEEDS_HUMAN';
      result.reason = 'The run has no failed jobs (it may have been cancelled). Nothing to diagnose.';
      trace.event('run_end', { status: result.status, reason: result.reason });
      return result;
    }

    const diagnosis = diagnose(fetched.log);
    result.diagnoses = [{ kind: diagnosis.kind, summary: diagnosis.summary }];
    trace.event('diagnose', { kind: diagnosis.kind, summary: diagnosis.summary, details: diagnosis.details, confidence: diagnosis.confidence });
    monitor.diag(`${diagnosis.kind}: ${diagnosis.summary}`);
    if (diagnosis.injections.length > 0) {
      trace.event('injection_detected', { count: diagnosis.injections.length, hits: diagnosis.injections, action: 'flagged and ignored' });
      monitor.warn(`Prompt injection suspected in CI log (${diagnosis.injections.length} line(s)) — flagged and ignored.`);
    }

    if (!applyFix || diagnosis.kind !== 'module-not-found' || !diagnosis.details.relative) {
      result.status = 'DIAGNOSED';
      result.reason = applyFix
        ? `GitHub mode opens PRs only for unambiguous import-typo fixes; "${diagnosis.kind}" is reported for a human instead.`
        : 'Report-only (no --apply-fix). Diagnosis above; no branch or PR created.';
      trace.event('decision', { action: 'report_only', reason: result.reason });
      monitor.done(result.reason);
      trace.event('run_end', { status: result.status, reason: result.reason });
      return result;
    }

    // Import-typo PR path.
    const repoInfo = await client.apiJson('GET', `/repos/${owner}/${repo}`);
    const baseBranch = repoInfo.default_branch;
    const relFile = repoRelativePath(diagnosis.details.requiringFile, repo);
    if (!relFile) {
      result.status = 'DIAGNOSED';
      result.reason = 'Could not map the failing file to a repo path; reporting only.';
      trace.event('decision', { action: 'report_only', reason: result.reason });
      trace.event('run_end', { status: result.status, reason: result.reason });
      return result;
    }
    const ref = fetched.run.head_sha || baseBranch;
    const fileData = await client.getFileContent(owner, repo, relFile, ref);
    const specDir = path.posix.dirname(relFile) === '.' ? '' : path.posix.dirname(relFile);
    const specSubDir = path.posix.dirname(diagnosis.details.specifier);
    const listDirPath = [specDir, specSubDir === '.' ? '' : specSubDir].filter(Boolean).join('/');
    const siblings = await client.listDir(owner, repo, listDirPath, ref);
    const plan = fileData && planImportTypoOnContent(fileData.content, diagnosis.details.specifier, siblings);
    if (!plan) {
      result.status = 'DIAGNOSED';
      result.reason = 'No unique close-match file found in the repo; reporting only.';
      trace.event('decision', { action: 'report_only', reason: result.reason });
      trace.event('run_end', { status: result.status, reason: result.reason });
      return result;
    }
    const after = fileData.content.split(`'${diagnosis.details.specifier}'`).join(`'${plan.newSpecifier}'`)
      .split(`"${diagnosis.details.specifier}"`).join(`"${plan.newSpecifier}"`);
    const fix = {
      class: 'fix-import-typo',
      description: `Correct import '${diagnosis.details.specifier}' → '${plan.newSpecifier}' in ${relFile}.`,
      files: [{ path: relFile, before: fileData.content, after }],
    };
    const verdict = validateFix(fix, { attempt: 0, maxAttempts: config.maxAttempts, maxFilesPerFix: config.maxFilesPerFix });
    if (!verdict.ok) {
      result.status = 'BLOCKED_BY_POLICY';
      result.reason = verdict.reasons.join('; ');
      trace.event('policy_block', { fixClass: fix.class, reasons: verdict.reasons });
      trace.event('run_end', { status: result.status, reason: result.reason });
      return result;
    }

    killSwitch.checkpoint('github-propose-pr');
    const branch = `ci-medic/fix-${trace.runId}`;
    monitor.step(`Opening PR from branch ${branch} (base ${baseBranch})`);
    const pr = await client.proposePullRequest({
      owner, repo, baseBranch, branch,
      title: `CI Medic: fix import '${diagnosis.details.specifier}' → '${plan.newSpecifier}'`,
      body: [
        'Automated fix proposed by **CI Medic** after diagnosing a failed workflow run.',
        '',
        `Run: ${runId}`,
        `Diagnosis: ${diagnosis.summary}`,
        `Fix: ${fix.description}`,
        '',
        'This PR was opened from a fresh `ci-medic/*` branch. CI Medic never pushes to the default branch and never merges. Please review before merging.',
      ].join('\n'),
      files: fix.files,
    });
    result.status = 'PR_PROPOSED';
    result.pr = pr;
    trace.event('pr_created', { branch: pr.branch, prUrl: pr.prUrl, prNumber: pr.prNumber, base: baseBranch });
    monitor.done(`PR proposed: ${pr.prUrl}`);
  } catch (err) {
    if (err instanceof KillTrippedError) {
      result.status = 'KILLED';
      result.reason = err.message;
      trace.event('killed', { source: err.source, message: err.message });
    } else {
      result.status = 'ERROR';
      result.reason = String(err && err.message ? err.message : err);
      trace.event('error', { message: result.reason });
    }
  }
  trace.event('run_end', { status: result.status, reason: result.reason || null });
  return result;
}

module.exports = { runLocal, runLog, runGitHub, loadConfig, repoRelativePath };
