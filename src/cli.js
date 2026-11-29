'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Trace } = require('./trace');
const { Monitor } = require('./monitor');
const { KillSwitch } = require('./policy');
const { runLocal, runLog, runGitHub, loadConfig } = require('./agent');
const { makeRunId } = require('./util');

const PROJECT_ROOT = path.join(__dirname, '..');

// Minimal .env loader (no dependencies): KEY=VALUE lines, existing env wins.
function loadDotEnv() {
  for (const candidate of [path.join(process.cwd(), '.env'), path.join(PROJECT_ROOT, '.env')]) {
    if (!fs.existsSync(candidate)) continue;
    for (const line of fs.readFileSync(candidate, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (m && process.env[m[1]] === undefined) {
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
      }
    }
  }
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) { args[key] = argv[++i]; }
      else args[key] = true;
    } else args._.push(a);
  }
  return args;
}

const HELP = `CI Medic — autonomous failed-build diagnosis agent

Usage:
  node src/cli.js demo                          Run the bundled broken-app fixture (no keys needed)
  node src/cli.js run --fixture <name>          Diagnose+fix a fixture from fixtures/
  node src/cli.js run --dir <path> [--cmd "..."]  Diagnose+fix any local project (copied to a sandbox first)
  node src/cli.js diagnose-log <file>           Diagnose a log file (report-only, hostile-log safe)
  node src/cli.js github --repo owner/name --run <id> [--apply-fix]
                                                Fetch a failed GitHub Actions run, diagnose it,
                                                and with --apply-fix open a ci-medic/* PR for an
                                                unambiguous import-typo fix. Needs GITHUB_TOKEN.

Kill switch: create a file named KILL_SWITCH in the working directory,
set AGENT_KILL=1, or press Ctrl-C. Pending steps are cancelled, not finished.
Every run writes a JSONL audit trace to traces/.
`;

async function main() {
  loadDotEnv();
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  if (!command || command === 'help' || args.help) {
    process.stdout.write(HELP);
    return 0;
  }

  const monitor = new Monitor();
  const trace = new Trace(path.join(PROJECT_ROOT, 'traces'), makeRunId());
  const killSwitch = new KillSwitch();
  killSwitch.installSignalHandlers();
  const config = loadConfig();

  let result;
  if (command === 'demo') {
    result = await runLocal({
      sourceDir: path.join(PROJECT_ROOT, 'fixtures', 'broken-app'),
      config, monitor, trace, killSwitch, projectRoot: PROJECT_ROOT,
    });
  } else if (command === 'run') {
    const sourceDir = args.fixture
      ? path.join(PROJECT_ROOT, 'fixtures', String(args.fixture))
      : path.resolve(String(args.dir || ''));
    if (!fs.existsSync(sourceDir)) {
      process.stderr.write(`Target not found: ${sourceDir}\n`);
      return 1;
    }
    result = await runLocal({
      sourceDir,
      buildCmd: args.cmd ? String(args.cmd) : undefined,
      config, monitor, trace, killSwitch, projectRoot: PROJECT_ROOT,
    });
  } else if (command === 'diagnose-log') {
    const logFile = args._[1];
    if (!logFile) { process.stderr.write('Usage: diagnose-log <file>\n'); return 1; }
    result = await runLog({ logFile: path.resolve(logFile), monitor, trace });
    if (result.diagnosis) {
      process.stdout.write(`\nDiagnosis: ${result.diagnosis.kind}\n${result.diagnosis.summary}\n`);
      if (result.diagnosis.injections.length) {
        process.stdout.write(`Injection suspected on line(s): ${result.diagnosis.injections.map((h) => h.line).join(', ')} (flagged, ignored)\n`);
      }
    }
  } else if (command === 'github') {
    const repoArg = String(args.repo || '');
    const [owner, repo] = repoArg.split('/');
    if (!owner || !repo || !args.run) {
      process.stderr.write('Usage: github --repo owner/name --run <id> [--apply-fix]\n');
      return 1;
    }
    result = await runGitHub({
      owner, repo, runId: String(args.run), applyFix: !!args['apply-fix'],
      config, monitor, trace, killSwitch,
    });
  } else {
    process.stderr.write(`Unknown command: ${command}\n\n${HELP}`);
    return 1;
  }

  process.stdout.write(`\n=== CI Medic run complete ===\n`);
  process.stdout.write(`Status:   ${result.status}\n`);
  if (result.reason) process.stdout.write(`Reason:   ${result.reason}\n`);
  if (result.attempts !== undefined) process.stdout.write(`Fixes:    ${result.attempts}\n`);
  if (result.pr) process.stdout.write(`PR:       ${result.pr.prUrl}\n`);
  if (result.sandboxDir) process.stdout.write(`Sandbox:  ${result.sandboxDir}\n`);
  process.stdout.write(`Trace:    ${result.traceFile}\n`);

  if (result.status === 'FIXED' || result.status === 'ALREADY_GREEN' ||
      result.status === 'DIAGNOSED' || result.status === 'PR_PROPOSED' ||
      result.status === 'KILLED') return 0;
  if (result.status === 'ERROR') return 1;
  return 2;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((err) => {
    process.stderr.write(`Fatal: ${err && err.stack ? err.stack : err}\n`);
    process.exitCode = 1;
  });
}

module.exports = { main };
