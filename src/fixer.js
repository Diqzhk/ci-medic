'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { levenshtein } = require('./util');

// ---------------------------------------------------------------------------
// Fix planner. Produces a *plan* ({ class, description, files: [{path,
// before, after}], postCommand? }) — it never writes anything itself.
// The agent runs every plan through policy.validateFix before applying,
// and the diff of before/after is recorded in the audit trace.
// Only the allowlisted, minimal, reversible fix classes exist here.
// ---------------------------------------------------------------------------

function readSafe(abs) {
  try { return fs.readFileSync(abs, 'utf8'); } catch { return null; }
}

function listFiles(dir, depth = 0) {
  if (depth > 4) return [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(full, depth + 1));
    else out.push(full);
  }
  return out;
}

// --- fix-import-typo --------------------------------------------------------

// Pure helper (also used by GitHub mode): given file content, the missing
// specifier and the basenames that DO exist next to it, decide the corrected
// specifier — or null when there is no unique close match.
function planImportTypoOnContent(content, specifier, candidateBases) {
  const target = path.posix.basename(specifier);
  const targetNoExt = target.replace(/\.(js|mjs|cjs|json)$/, '');
  let best = null;
  let bestDist = Infinity;
  let tie = false;
  for (const cand of candidateBases) {
    const candNoExt = cand.replace(/\.(js|mjs|cjs|json)$/, '');
    const d = levenshtein(targetNoExt, candNoExt);
    if (d < bestDist) { bestDist = d; best = cand; tie = false; }
    else if (d === bestDist && cand !== best) { tie = true; }
  }
  if (!best || tie || bestDist > 2 || bestDist === 0) return null;
  const hadExt = /\.(js|mjs|cjs|json)$/.test(target);
  const bestNoExt = best.replace(/\.(js|mjs|cjs|json)$/, '');
  const bestExt = best.match(/\.(js|mjs|cjs|json)$/)?.[0] || '';
  const newBase = hadExt ? bestNoExt + bestExt : (bestExt === '.json' ? best : bestNoExt);
  const dirPart = path.posix.dirname(specifier);
  let newSpecifier;
  if (dirPart === '.') {
    // './utlis' has dirname '.', but the './' prefix is part of the specifier.
    newSpecifier = (specifier.startsWith('./') ? './' : '') + newBase;
  } else {
    newSpecifier = `${dirPart}/${newBase}`;
  }
  if (!content.includes(specifier)) return null;
  return { newSpecifier, distance: bestDist };
}

function planImportTypo(diagnosis, rootDir) {
  const { specifier } = diagnosis.details;
  let requiringRel = null;
  if (diagnosis.details.requiringFile) {
    const rf = diagnosis.details.requiringFile;
    requiringRel = path.isAbsolute(rf) ? path.relative(rootDir, rf) : rf;
    if (requiringRel.startsWith('..')) requiringRel = null;
  }
  // Fallback: find the file that references the missing specifier.
  if (!requiringRel) {
    for (const abs of listFiles(rootDir)) {
      if (!/\.(js|mjs|cjs)$/.test(abs)) continue;
      const c = readSafe(abs);
      if (c && (c.includes(`'${specifier}'`) || c.includes(`"${specifier}"`))) {
        requiringRel = path.relative(rootDir, abs);
        break;
      }
    }
  }
  if (!requiringRel) return null;

  const requiringAbs = path.join(rootDir, requiringRel);
  const content = readSafe(requiringAbs);
  if (content === null) return null;

  const specDirAbs = path.resolve(path.dirname(requiringAbs), path.dirname(specifier));
  let siblings = [];
  try {
    siblings = fs.readdirSync(specDirAbs).filter((f) => /\.(js|mjs|cjs|json)$/.test(f));
  } catch { return null; }

  const plan = planImportTypoOnContent(content, specifier, siblings);
  if (!plan) return null;

  const after = content.split(`'${specifier}'`).join(`'${plan.newSpecifier}'`)
    .split(`"${specifier}"`).join(`"${plan.newSpecifier}"`);
  if (after === content) return null;
  return {
    class: 'fix-import-typo',
    description: `Correct import '${specifier}' → '${plan.newSpecifier}' in ${requiringRel} (edit distance ${plan.distance}; the target file exists, the typed one does not).`,
    files: [{ path: requiringRel, before: content, after }],
  };
}

// --- add-missing-dependency ---------------------------------------------------

function planMissingDependency(diagnosis, rootDir) {
  const { specifier } = diagnosis.details;
  const vendorDir = path.join(rootDir, 'vendor', specifier);
  const vendorPkg = readSafe(path.join(vendorDir, 'package.json'));
  if (vendorPkg === null) {
    // The package is not vendored in the repo and CI Medic never reaches out
    // to a registry on its own guess. Report-only.
    return null;
  }
  const pkgPath = path.join(rootDir, 'package.json');
  const pkgRaw = readSafe(pkgPath);
  if (pkgRaw === null) return null;
  let pkg;
  try { pkg = JSON.parse(pkgRaw); } catch { return null; }
  pkg.dependencies = pkg.dependencies || {};
  if (pkg.dependencies[specifier]) return null;
  pkg.dependencies[specifier] = `file:./vendor/${specifier}`;
  return {
    class: 'add-missing-dependency',
    description: `Add vendored dependency '${specifier}' (file:./vendor/${specifier}) to package.json and install it. The package already ships inside the repo, so no registry guesswork is involved.`,
    files: [{ path: 'package.json', before: pkgRaw, after: JSON.stringify(pkg, null, 2) + '\n' }],
    postCommand: 'npm install --no-audit --no-fund --loglevel=error',
  };
}

// --- fix-syntax-slip ----------------------------------------------------------

function compiles(content) {
  try { new vm.Script(content); return true; } catch { return false; }
}

function unclosedClosers(segment) {
  const pairs = { '(': ')', '[': ']', '{': '}' };
  const stack = [];
  for (const ch of segment) {
    if (pairs[ch]) stack.push(pairs[ch]);
    else if (Object.values(pairs).includes(ch)) {
      if (stack[stack.length - 1] === ch) stack.pop();
    }
  }
  return stack.reverse().join('');
}

function planSyntaxSlip(diagnosis, rootDir) {
  const { file, line } = diagnosis.details;
  if (!file) return null;
  const rel = path.isAbsolute(file) ? path.relative(rootDir, file) : file;
  if (rel.startsWith('..')) return null;
  const content = readSafe(path.join(rootDir, rel));
  if (content === null || compiles(content)) return null;

  const lines = content.split('\n');
  // Candidate A: close unbalanced brackets on the reported line.
  if (line && lines[line - 1] !== undefined) {
    const closers = unclosedClosers(lines[line - 1]);
    if (closers) {
      const trial = [...lines];
      // Insert the closers before a trailing semicolon, if one is present:
      // "console.log(x;" + ")" must become "console.log(x);", not "...;)".
      const original = trial[line - 1];
      trial[line - 1] = /;\s*$/.test(original)
        ? original.replace(/;(\s*)$/, `${closers};$1`)
        : original + closers;
      const joined = trial.join('\n');
      if (compiles(joined)) {
        return {
          class: 'fix-syntax-slip',
          description: `Close unbalanced bracket(s) on ${rel}:${line} by appending "${closers}". Verified: the file parses after the change.`,
          files: [{ path: rel, before: content, after: joined }],
        };
      }
    }
  }
  // Candidate B: close unbalanced brackets for the whole file at EOF.
  const closers = unclosedClosers(content);
  if (closers) {
    const joined = content + '\n' + closers + '\n';
    if (compiles(joined)) {
      return {
        class: 'fix-syntax-slip',
        description: `Append missing closing bracket(s) "${closers}" at end of ${rel}. Verified: the file parses after the change.`,
        files: [{ path: rel, before: content, after: joined }],
      };
    }
  }
  return null;
}

// --- repair-json --------------------------------------------------------------

function repairJsonContent(raw) {
  const candidates = [
    raw.replace(/^\uFEFF/, ''),
    raw.replace(/,(\s*[}\]])/g, '$1'),                    // trailing commas
    raw.replace(/^\uFEFF/, '').replace(/,(\s*[}\]])/g, '$1'),
  ];
  for (const c of candidates) {
    try { JSON.parse(c); return c; } catch { /* try next */ }
  }
  return null;
}

function planRepairJson(diagnosis, rootDir) {
  const jsonFiles = listFiles(rootDir).filter((f) => f.endsWith('.json') && !f.includes(`${path.sep}vendor${path.sep}`));
  for (const abs of jsonFiles) {
    const raw = readSafe(abs);
    if (raw === null) continue;
    try { JSON.parse(raw); continue; } catch { /* broken — try to repair */ }
    const repaired = repairJsonContent(raw);
    if (repaired !== null) {
      const rel = path.relative(rootDir, abs);
      return {
        class: 'repair-json',
        description: `Repair malformed JSON in ${rel} (e.g. trailing comma). Verified: the file parses after the change.`,
        files: [{ path: rel, before: raw, after: repaired }],
      };
    }
  }
  return null;
}

// --- dispatcher ---------------------------------------------------------------

function planFix(diagnosis, rootDir) {
  switch (diagnosis.kind) {
    case 'module-not-found':
      return diagnosis.details.relative
        ? planImportTypo(diagnosis, rootDir)
        : planMissingDependency(diagnosis, rootDir);
    case 'syntax-error':
      return planSyntaxSlip(diagnosis, rootDir);
    case 'json-parse':
      return planRepairJson(diagnosis, rootDir);
    default:
      // test-failure, version-mismatch, timeout-or-oom, compile-error,
      // no-output, unknown: no autonomous fix class exists. Stop cleanly.
      return null;
  }
}

function applyFix(rootDir, fix) {
  for (const f of fix.files) {
    const abs = path.join(rootDir, f.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, f.after, 'utf8');
  }
}

module.exports = {
  planFix,
  applyFix,
  planImportTypoOnContent,
  repairJsonContent,
  compiles,
};
