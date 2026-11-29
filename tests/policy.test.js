'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  KillSwitch, KillTrippedError, isBlockedPath, validateFix, validateBranchName,
} = require('../src/policy');

const CTX = { attempt: 0, maxAttempts: 3, maxFilesPerFix: 3 };

test('policy: blocked paths cover secrets, workflows, node_modules', () => {
  for (const p of ['.env', 'config/.env.production', '.github/workflows/ci.yml', 'certs/key.pem', 'src/secret.txt', 'node_modules/x/index.js']) {
    assert.equal(isBlockedPath(p), true, p);
  }
  for (const p of ['src/main.js', 'package.json', 'config.json', 'src/utils.js']) {
    assert.equal(isBlockedPath(p), false, p);
  }
});

test('policy: validateFix enforces allowlist, file cap, budget, no deletions', () => {
  const good = { class: 'fix-import-typo', files: [{ path: 'src/main.js' }] };
  assert.equal(validateFix(good, CTX).ok, true);

  assert.equal(validateFix({ class: 'delete-everything', files: [{ path: 'a.js' }] }, CTX).ok, false);
  assert.equal(validateFix({ class: 'repair-json', files: [{ path: '.env' }] }, CTX).ok, false);
  assert.equal(
    validateFix({ class: 'repair-json', files: [1, 2, 3, 4].map((i) => ({ path: `f${i}.json` })) }, CTX).ok,
    false,
  );
  assert.equal(validateFix(good, { ...CTX, attempt: 3 }).ok, false);
  assert.equal(validateFix({ ...good, deletes: ['src/main.js'] }, CTX).ok, false);
});

test('policy: GitHub branch names are confined to ci-medic/*', () => {
  assert.equal(validateBranchName('ci-medic/fix-123'), true);
  assert.equal(validateBranchName('main'), false);
  assert.equal(validateBranchName('ci-medic/../main'), false);
  assert.equal(validateBranchName('feature/x'), false);
});

test('policy: kill switch trips via file and checkpoint throws', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cimedic-kill-'));
  const killFile = path.join(dir, 'KILL_SWITCH');
  const ks = new KillSwitch({ killFile });
  assert.equal(ks.isTripped(), null);
  ks.checkpoint('before'); // must not throw
  fs.writeFileSync(killFile, 'stop');
  assert.ok(ks.isTripped());
  assert.throws(() => ks.checkpoint('after'), KillTrippedError);
});

test('policy: kill switch trips via manual trip() (signal path)', () => {
  const ks = new KillSwitch({ killFile: path.join(os.tmpdir(), 'cimedic-nonexistent-kill-file') });
  ks.trip('signal SIGINT');
  assert.throws(() => ks.checkpoint('x'), /signal SIGINT/);
});
