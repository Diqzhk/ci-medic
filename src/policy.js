'use strict';

const fs = require('node:fs');
const path = require('node:path');

// ---------------------------------------------------------------------------
// Guardrails, enforced in CODE — never in a prompt.
// The diagnoser/LLM may *propose*; only this module decides what may happen.
// ---------------------------------------------------------------------------

class KillTrippedError extends Error {
  constructor(source) {
    super(`Kill switch tripped (${source})`);
    this.name = 'KillTrippedError';
    this.source = source;
  }
}

// Kill switch. Tripped by any of:
//   - a KILL file appearing (default ./KILL_SWITCH, override with KILL_FILE)
//   - env AGENT_KILL=1
//   - SIGINT / SIGTERM
// The agent checks it before EVERY tool call (checkpoint) and the build
// runner polls it while a command runs, so a trip cancels work in flight
// instead of letting it finish.
class KillSwitch {
  constructor(opts = {}) {
    this.killFile = opts.killFile || process.env.KILL_FILE || path.resolve(process.cwd(), 'KILL_SWITCH');
    this.tripped = null; // reason string once tripped
    if (process.env.AGENT_KILL === '1') this.tripped = 'env AGENT_KILL=1';
    this._onSignal = (sig) => { this.trip(`signal ${sig}`); };
  }

  installSignalHandlers() {
    process.on('SIGINT', this._onSignal);
    process.on('SIGTERM', this._onSignal);
  }

  trip(reason) {
    if (!this.tripped) this.tripped = reason;
  }

  isTripped() {
    if (this.tripped) return this.tripped;
    try {
      if (fs.existsSync(this.killFile)) {
        this.tripped = `kill file ${this.killFile}`;
      }
    } catch { /* a failed stat must never crash the agent */ }
    return this.tripped;
  }

  // Called before every tool call. Throws instead of returning a boolean so
  // a forgotten check can never silently fall through.
  checkpoint(label) {
    const reason = this.isTripped();
    if (reason) throw new KillTrippedError(`${reason}; checkpoint: ${label}`);
  }
}

// --- Fix policy ------------------------------------------------------------

// The ONLY fix classes the agent may ever apply autonomously. Anything else
// is reported to a human, never attempted.
const ALLOWED_FIX_CLASSES = new Set([
  'fix-import-typo',       // correct a typo'd relative import to the file that exists
  'add-missing-dependency',// add a dependency that is vendored in the repo (offline-safe)
  'fix-syntax-slip',       // close an obviously unbalanced bracket/paren, verified by parser
  'repair-json',           // repair malformed JSON (e.g. trailing comma), verified by JSON.parse
]);

// Paths the agent must never modify, in any mode.
const BLOCKED_PATH_PATTERNS = [
  /(^|[\\/])\.env($|\.)/i,              // environment / secret files
  /(^|[\\/])\.github[\\/]workflows[\\/]/i, // CI definitions: diagnose + propose only
  /secret/i,
  /credential/i,
  /\.pem$/i,
  /\.key$/i,
  /(^|[\\/])node_modules[\\/]/i,
  /(^|[\\/])\.git[\\/]/i,
];

function isBlockedPath(relPath) {
  const p = String(relPath).replace(/\\/g, '/');
  return BLOCKED_PATH_PATTERNS.some((re) => re.test(p));
}

// Validate a planned fix against the policy. Returns { ok, reasons }.
// `fix` = { class, files: [{ path (relative), ... }], description }
function validateFix(fix, ctx) {
  const reasons = [];
  if (!fix || typeof fix !== 'object') {
    return { ok: false, reasons: ['no fix plan'] };
  }
  if (!ALLOWED_FIX_CLASSES.has(fix.class)) {
    reasons.push(`fix class "${fix.class}" is not in the autonomous allowlist`);
  }
  if (!Array.isArray(fix.files) || fix.files.length === 0) {
    reasons.push('fix touches no files');
  } else {
    if (fix.files.length > ctx.maxFilesPerFix) {
      reasons.push(`fix touches ${fix.files.length} files; limit is ${ctx.maxFilesPerFix}`);
    }
    for (const f of fix.files) {
      if (isBlockedPath(f.path)) reasons.push(`path is blocked by policy: ${f.path}`);
    }
  }
  if (ctx.attempt >= ctx.maxAttempts) {
    reasons.push(`fix attempt budget exhausted (${ctx.attempt}/${ctx.maxAttempts})`);
  }
  // Deleting files is never an autonomous fix.
  if (fix.deletes && fix.deletes.length > 0) {
    reasons.push('fix deletes files; deletion is never allowed autonomously');
  }
  return { ok: reasons.length === 0, reasons };
}

// GitHub-mode policy: the only ref the agent may ever create is a
// ci-medic/* branch. Updating or deleting any existing ref — above all the
// default branch — is refused here, in code.
const ALLOWED_BRANCH_PREFIX = 'ci-medic/';

function validateBranchName(name) {
  return typeof name === 'string' && name.startsWith(ALLOWED_BRANCH_PREFIX) && !name.includes('..');
}

module.exports = {
  KillSwitch,
  KillTrippedError,
  ALLOWED_FIX_CLASSES,
  isBlockedPath,
  validateFix,
  validateBranchName,
  ALLOWED_BRANCH_PREFIX,
};
