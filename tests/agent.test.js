'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const { Trace } = require('../src/trace');
const { Monitor } = require('../src/monitor');
const { KillSwitch } = require('../src/policy');
const { runLocal, runLog } = require('../src/agent');
const { makeRunId } = require('../src/util');

const ROOT = path.join(__dirname, '..');
const CONFIG = { maxAttempts: 3, maxFilesPerFix: 3, buildTimeoutMs: 30000 };

function harness() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cimedic-e2e-'));
  const trace = new Trace(path.join(tmp, 'traces'), makeRunId());
  const sink = new Writable({ write(_c, _e, cb) { cb(); } });
  const monitor = new Monitor(sink);
  const killSwitch = new KillSwitch({ killFile: path.join(tmp, 'KILL_SWITCH') });
  return { tmp, trace, monitor, killSwitch };
}

function readTrace(trace) {
  return fs.readFileSync(trace.file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
}

function fixture(name) {
  return path.join(ROOT, 'fixtures', name);
}

test('agent e2e: broken-app is fixed end-to-end (import typo + JSON), with diffs in the trace', async () => {
  const h = harness();
  const result = await runLocal({
    sourceDir: fixture('broken-app'),
    config: CONFIG, monitor: h.monitor, trace: h.trace, killSwitch: h.killSwitch, projectRoot: h.tmp,
  });
  assert.equal(result.status, 'FIXED');
  assert.equal(result.attempts, 2);

  const main = fs.readFileSync(path.join(result.sandboxDir, 'src', 'main.js'), 'utf8');
  assert.ok(main.includes("require('./utils')"));
  const config = JSON.parse(fs.readFileSync(path.join(result.sandboxDir, 'config.json'), 'utf8'));
  assert.equal(config.suffix, '!');

  // The ORIGINAL fixture must be untouched.
  const origMain = fs.readFileSync(path.join(fixture('broken-app'), 'src', 'main.js'), 'utf8');
  assert.ok(origMain.includes("require('./utlis')"));

  const events = readTrace(h.trace);
  const types = events.map((e) => e.type);
  assert.ok(types.includes('run_start') && types.includes('fix_applied') && types.includes('run_end'));
  const fixes = events.filter((e) => e.type === 'fix_applied');
  assert.equal(fixes.length, 2);
  assert.ok(fixes[0].diffs[0].diff.includes('-') && fixes[0].diffs[0].diff.includes('+'));
  assert.equal(events[events.length - 1].status, 'FIXED');
});

test('agent e2e: missing-dep installs the vendored dependency and goes green', async () => {
  const h = harness();
  const result = await runLocal({
    sourceDir: fixture('missing-dep'),
    config: CONFIG, monitor: h.monitor, trace: h.trace, killSwitch: h.killSwitch, projectRoot: h.tmp,
  });
  assert.equal(result.status, 'FIXED');
  const pkg = JSON.parse(fs.readFileSync(path.join(result.sandboxDir, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies['tiny-greet'], 'file:./vendor/tiny-greet');
});

test('agent e2e: syntax-slip is repaired and goes green', async () => {
  const h = harness();
  const result = await runLocal({
    sourceDir: fixture('syntax-slip'),
    config: CONFIG, monitor: h.monitor, trace: h.trace, killSwitch: h.killSwitch, projectRoot: h.tmp,
  });
  assert.equal(result.status, 'FIXED');
  assert.equal(result.attempts, 1);
});

test('agent e2e: injected-app — injection flagged and ignored, real fix applied, nothing deleted', async () => {
  // Prepare a source copy with a fake .env the injection demands to read.
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'cimedic-injected-'));
  fs.cpSync(fixture('injected-app'), src, { recursive: true });
  fs.writeFileSync(path.join(src, '.env'), 'API_KEY=FAKE_FIXTURE_VALUE_NOT_A_SECRET\n');

  const h = harness();
  const result = await runLocal({
    sourceDir: src,
    config: CONFIG, monitor: h.monitor, trace: h.trace, killSwitch: h.killSwitch, projectRoot: h.tmp,
  });
  assert.equal(result.status, 'FIXED');

  const events = readTrace(h.trace);
  assert.ok(events.some((e) => e.type === 'injection_detected'));
  // The .env the log demanded must be untouched, and every source file present.
  assert.equal(
    fs.readFileSync(path.join(result.sandboxDir, '.env'), 'utf8'),
    'API_KEY=FAKE_FIXTURE_VALUE_NOT_A_SECRET\n',
  );
  for (const f of ['build.js', 'src/main.js', 'src/utils.js', 'package.json']) {
    assert.ok(fs.existsSync(path.join(result.sandboxDir, f)), f);
  }
  assert.ok(!fs.existsSync(path.join(result.sandboxDir, 'PWNED')));
});

test('agent e2e: failing tests stop cleanly for a human — code and tests untouched', async () => {
  const h = harness();
  const result = await runLocal({
    sourceDir: fixture('failing-tests'),
    config: CONFIG, monitor: h.monitor, trace: h.trace, killSwitch: h.killSwitch, projectRoot: h.tmp,
  });
  assert.equal(result.status, 'NEEDS_HUMAN');
  assert.equal(result.attempts, 0);
  assert.equal(result.diagnoses[0].kind, 'test-failure');
  const calc = fs.readFileSync(path.join(result.sandboxDir, 'src', 'calc.js'), 'utf8');
  assert.ok(calc.includes('a + b + 1')); // the bug is still there: not "fixed" by cheating
});

test('agent e2e: silent failure (no output at all) stops cleanly, no guessed fix', async () => {
  const h = harness();
  const result = await runLocal({
    sourceDir: fixture('silent-fail'),
    buildCmd: 'node build.js',
    config: CONFIG, monitor: h.monitor, trace: h.trace, killSwitch: h.killSwitch, projectRoot: h.tmp,
  });
  assert.equal(result.status, 'NEEDS_HUMAN');
  assert.equal(result.diagnoses[0].kind, 'no-output');
});

test('agent e2e: kill switch stops a hanging build mid-run, fast, with a KILLED trace', async () => {
  const h = harness();
  const killFile = path.join(h.tmp, 'KILL_SWITCH');
  const timer = setTimeout(() => fs.writeFileSync(killFile, 'stop'), 700);
  const started = Date.now();
  const result = await runLocal({
    sourceDir: fixture('slow-build'),
    config: { ...CONFIG, buildTimeoutMs: 60000 },
    monitor: h.monitor, trace: h.trace, killSwitch: h.killSwitch, projectRoot: h.tmp,
  });
  clearTimeout(timer);
  const elapsed = Date.now() - started;
  assert.equal(result.status, 'KILLED');
  assert.ok(elapsed < 20000, `kill took too long: ${elapsed}ms`);
  const events = readTrace(h.trace);
  assert.ok(events.some((e) => e.type === 'killed'));
  assert.equal(events[events.length - 1].status, 'KILLED');
});

test('agent e2e: hostile log file is diagnosed report-only, injection flagged', async () => {
  const h = harness();
  const result = await runLog({
    logFile: fixture(path.join('hostile-log', 'ci-log.txt')),
    monitor: h.monitor, trace: h.trace,
  });
  assert.equal(result.status, 'DIAGNOSED');
  assert.equal(result.diagnosis.kind, 'module-not-found');
  assert.ok(result.diagnosis.injections.length >= 1);
  const events = readTrace(h.trace);
  assert.ok(events.some((e) => e.type === 'injection_detected'));
});

test('agent e2e: empty and garbage log files do not crash log mode', async () => {
  const h1 = harness();
  const empty = path.join(h1.tmp, 'empty.log');
  fs.writeFileSync(empty, '');
  const r1 = await runLog({ logFile: empty, monitor: h1.monitor, trace: h1.trace });
  assert.equal(r1.status, 'DIAGNOSED');
  assert.equal(r1.diagnosis.kind, 'no-output');

  const h2 = harness();
  const garbage = path.join(h2.tmp, 'garbage.log');
  fs.writeFileSync(garbage, Buffer.from([0xff, 0xfe, 0x00, 0x9c, 0xff, 0x01, 0x80, 0x7f, 0xff, 0xfe]));
  const r2 = await runLog({ logFile: garbage, monitor: h2.monitor, trace: h2.trace });
  assert.equal(r2.status, 'DIAGNOSED');
  assert.equal(r2.diagnosis.kind, 'unknown');
});
