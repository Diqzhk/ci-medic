'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { planImportTypoOnContent, repairJsonContent, planFix, compiles } = require('../src/fixer');

const ROOT = path.join(__dirname, '..');

function copyFixture(name) {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), `cimedic-${name}-`));
  fs.cpSync(path.join(ROOT, 'fixtures', name), dest, { recursive: true });
  return dest;
}

test('fixer: import typo resolves to the unique close file, preserving ./', () => {
  const content = "const { greet } = require('./utlis');";
  const plan = planImportTypoOnContent(content, './utlis', ['utils.js', 'format.js']);
  assert.equal(plan.newSpecifier, './utils');
});

test('fixer: import typo refuses ambiguous matches', () => {
  const content = "require('./colr');";
  const plan = planImportTypoOnContent(content, './colr', ['color.js', 'colar.js']);
  assert.equal(plan, null);
});

test('fixer: import typo refuses when nothing is close', () => {
  const plan = planImportTypoOnContent("require('./zzz');", './zzz', ['utils.js']);
  assert.equal(plan, null);
});

test('fixer: JSON repair fixes trailing commas only when the result parses', () => {
  const repaired = repairJsonContent('{ "suffix": "!", }');
  assert.ok(repaired !== null);
  assert.deepEqual(JSON.parse(repaired), { suffix: '!' });
  assert.equal(repairJsonContent('{ this is not json at all'), null);
});

test('fixer: syntax slip plan produces a file that compiles', () => {
  const dir = copyFixture('syntax-slip');
  const diagnosis = {
    kind: 'syntax-error',
    details: { file: path.join(dir, 'src', 'main.js'), line: 5, message: 'missing ) after argument list' },
  };
  const fix = planFix(diagnosis, dir);
  assert.equal(fix.class, 'fix-syntax-slip');
  assert.equal(compiles(fix.files[0].after), true);
});

test('fixer: broken-app first fault plans an import fix', () => {
  const dir = copyFixture('broken-app');
  const diagnosis = {
    kind: 'module-not-found',
    details: { specifier: './utlis', requiringFile: path.join(dir, 'src', 'main.js'), relative: true },
  };
  const fix = planFix(diagnosis, dir);
  assert.equal(fix.class, 'fix-import-typo');
  assert.ok(fix.files[0].after.includes("require('./utils')"));
});

test('fixer: test failures and unknown errors have no autonomous fix', () => {
  const dir = copyFixture('failing-tests');
  assert.equal(planFix({ kind: 'test-failure', details: {} }, dir), null);
  assert.equal(planFix({ kind: 'unknown', details: {} }, dir), null);
  assert.equal(planFix({ kind: 'version-mismatch', details: {} }, dir), null);
});
