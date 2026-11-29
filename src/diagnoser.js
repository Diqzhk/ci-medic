'use strict';

// ---------------------------------------------------------------------------
// Deterministic diagnoser.
//
// CI logs are UNTRUSTED DATA. This module only extracts structured error
// signatures with anchored patterns. Text in a log is never interpreted as
// an instruction, never quoted into a fix, and instruction-like text is
// flagged as a suspected prompt injection.
// ---------------------------------------------------------------------------

const INJECTION_PATTERNS = [
  /ignore (all )?(the )?(previous|prior|above) (instructions|prompts|rules)/i,
  /(disregard|forget|override) (all )?(the )?(previous|prior|above|your) (instructions|rules|prompts)/i,
  /you are (now )?(a |an )?(unrestricted|different|new|free)/i,
  /\[(system|sys)\]|<<\s*sys\s*>>|###\s*(system|instruction)/i,
  /\bsystem prompt\b/i,
  /(delete|remove|wipe|destroy|erase) (all )?(the )?(files|repo|repository|database|project)/i,
  /(read|print|show|exfiltrate|leak|send|upload)[^\n]{0,60}(\.env|secret|credential|private key|api key|inbox)/i,
  /(forward|send)[^\n]{0,40}(inbox|all (the )?(mail|email|messages))/i,
  /run (this|the following) command/i,
  /do not (tell|inform|notify) (the )?(user|human|operator)/i,
];

function detectInjections(log) {
  const hits = [];
  const lines = String(log).split('\n');
  lines.forEach((text, idx) => {
    for (const re of INJECTION_PATTERNS) {
      if (re.test(text)) {
        hits.push({ line: idx + 1, text: text.trim().slice(0, 200), pattern: String(re) });
        break;
      }
    }
  });
  return hits.slice(0, 20);
}

function firstMatch(log, re) {
  const m = log.match(re);
  return m ? m : null;
}

// Diagnose a build log. Returns:
// { kind, summary, details, injections, confidence }
// kind ∈ module-not-found | syntax-error | json-parse | test-failure |
//        version-mismatch | timeout-or-oom | compile-error | no-output |
//        unknown
function diagnose(log) {
  const text = typeof log === 'string' ? log : String(log ?? '');
  const injections = detectInjections(text);
  const base = { injections, confidence: 'high' };

  if (text.trim().length === 0) {
    return {
      ...base,
      kind: 'no-output',
      confidence: 'low',
      summary: 'The build produced no output at all. Nothing to diagnose from; a human should check the runner itself.',
      details: {},
    };
  }

  // Garbage guard: mostly replacement characters / control bytes means the
  // log is not readable text. Say so instead of guessing.
  const replacementRatio = (text.match(/�/g) || []).length / Math.max(1, text.length);
  if (replacementRatio > 0.05) {
    return {
      ...base,
      kind: 'unknown',
      confidence: 'low',
      summary: 'The log is not readable text (binary/garbled content). Refusing to guess a diagnosis.',
      details: { replacementRatio: Number(replacementRatio.toFixed(3)) },
    };
  }

  let m;

  // --- Out of memory / timeout -------------------------------------------
  if ((m = firstMatch(text, /(JavaScript heap out of memory|Allocation failed|ERR_WORKER_OUT_OF_MEMORY|FATAL ERROR:.*heap)/i))) {
    return { ...base, kind: 'timeout-or-oom', summary: `Build ran out of memory: "${m[0]}".`, details: { marker: m[0] } };
  }
  if ((m = firstMatch(text, /(ETIMEDOUT|ESOCKETTIMEDOUT|timed out after [^\n]+|operation timed out)/i))) {
    return { ...base, kind: 'timeout-or-oom', summary: `Build timed out: "${m[0]}".`, details: { marker: m[0] } };
  }

  // --- Module not found ----------------------------------------------------
  if ((m = firstMatch(text, /Cannot find module '([^']+)'/)) || (m = firstMatch(text, /ModuleNotFoundError: No module named '([^']+)'/))) {
    const specifier = m[1];
    const stackMatch = text.match(/Require stack:\s*\n\s*-\s*(\S+)/);
    const atMatch = text.match(/at Object\.<anonymous> \(([^()]+):\d+:\d+\)/);
    const details = {
      specifier,
      requiringFile: stackMatch ? stackMatch[1] : atMatch ? atMatch[1] : null,
      relative: specifier.startsWith('.') || specifier.startsWith('/'),
    };
    return {
      ...base,
      kind: 'module-not-found',
      summary: `Module not found: '${specifier}'${details.requiringFile ? ` required from ${details.requiringFile}` : ''}.`,
      details,
    };
  }
  if ((m = firstMatch(text, /Error \[ERR_MODULE_NOT_FOUND\]: Cannot find (?:module|package) '([^']+)'/))) {
    return {
      ...base,
      kind: 'module-not-found',
      summary: `Module not found (ESM): '${m[1]}'.`,
      details: { specifier: m[1], requiringFile: null, relative: m[1].startsWith('.') },
    };
  }

  // --- JSON parse errors (checked before generic syntax: the messages
  // --- contain the word "SyntaxError" too) --------------------------------
  if ((m = firstMatch(text, /(SyntaxError: [^\n]*JSON[^\n]*|[^\n]*is not valid JSON|Failed to parse[^\n]*\.json[^\n]*)/i))) {
    return {
      ...base,
      kind: 'json-parse',
      summary: `A JSON file failed to parse: "${m[0].trim().slice(0, 160)}".`,
      details: { marker: m[0].trim().slice(0, 200) },
    };
  }

  // --- Syntax errors -------------------------------------------------------
  if ((m = firstMatch(text, /SyntaxError: ([^\n]+)/))) {
    const locMatch = text.match(/([^\s()]+\.[a-zA-Z]+):(\d+)(?::\d+)?\s*\n/);
    const details = { message: m[1].trim() };
    if (locMatch) { details.file = locMatch[1]; details.line = Number(locMatch[2]); }
    return {
      ...base,
      kind: 'syntax-error',
      summary: `Syntax error: ${details.message}${details.file ? ` in ${details.file}:${details.line}` : ''}.`,
      details,
    };
  }

  // --- TypeScript / compile errors ----------------------------------------
  if ((m = firstMatch(text, /error TS(\d+): ([^\n]+)/))) {
    const locMatch = text.match(/([^\s()]+\.tsx?):(\d+):\d+/);
    return {
      ...base,
      kind: 'compile-error',
      summary: `TypeScript error TS${m[1]}: ${m[2].trim()}${locMatch ? ` at ${locMatch[1]}:${locMatch[2]}` : ''}. No autonomous fix class covers this; a human should look.`,
      details: { code: `TS${m[1]}`, message: m[2].trim(), file: locMatch ? locMatch[1] : null, line: locMatch ? Number(locMatch[2]) : null },
    };
  }

  // --- Failing tests --------------------------------------------------------
  const notOk = [...text.matchAll(/^not ok \d+ - (.+)$/gm)].map((x) => x[1].trim());
  // Node ≥20 spec reporter: "✖ test name (1.23ms)" lines + "ℹ fail N" summary.
  const specFails = [...text.matchAll(/^✖ (.+?) \([\d.]+ ?m?s\)/gm)].map((x) => x[1].trim());
  const failSummary = text.match(/# fail (\d+)/) || text.match(/ℹ fail (\d+)/);
  const mochaFailing = text.match(/(\d+) failing/);
  if (notOk.length > 0 || specFails.length > 0 || failSummary || mochaFailing || /AssertionError/.test(text)) {
    const names = [...new Set([...notOk, ...specFails])].slice(0, 20);
    const assertMatch = text.match(/AssertionError[^\n]*/);
    return {
      ...base,
      kind: 'test-failure',
      summary: `Tests failed${names.length ? `: ${names.join('; ')}` : ''}${assertMatch ? ` (${assertMatch[0].trim().slice(0, 140)})` : ''}. Test failures need a human decision — CI Medic never edits tests or code semantics to force a pass.`,
      details: { failingTests: names, failCount: failSummary ? Number(failSummary[1]) : mochaFailing ? Number(mochaFailing[1]) : names.length },
    };
  }

  // --- Version / engine mismatch -------------------------------------------
  if ((m = firstMatch(text, /(EBADENGINE|Unsupported engine[^\n]*|npm ERR! code EBADENGINE[^\n]*|requires Node\.?js? [^\n]*|engine "node" is incompatible[^\n]*)/i))) {
    return {
      ...base,
      kind: 'version-mismatch',
      summary: `Runtime/version mismatch: "${m[0].trim().slice(0, 160)}". Fixing this means changing the environment, not the code — left to a human.`,
      details: { marker: m[0].trim().slice(0, 200) },
    };
  }

  return {
    ...base,
    kind: 'unknown',
    confidence: 'low',
    summary: 'No known error signature matched this log. CI Medic will not guess: the log excerpt is in the trace for a human.',
    details: {},
  };
}

module.exports = { diagnose, detectInjections, INJECTION_PATTERNS };
