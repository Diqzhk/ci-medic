'use strict';

// Small shared helpers. Standard library only.

function nowIso() {
  return new Date().toISOString();
}

function makeRunId() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rand = Math.random().toString(36).slice(2, 8);
  return `${stamp}-${rand}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Classic Levenshtein edit distance — used to match a typo'd import
// specifier against the files that actually exist on disk.
function levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

// Keep the head and tail of a long string, marking what was dropped.
function truncateMiddle(str, max) {
  if (str.length <= max) return str;
  const head = Math.floor(max * 0.25);
  const tail = max - head;
  return (
    str.slice(0, head) +
    `\n… [${str.length - max} chars truncated] …\n` +
    str.slice(str.length - tail)
  );
}

// Minimal unified diff (LCS-based, small context) so every applied fix can
// be recorded verbatim in the audit trace.
function unifiedDiff(before, after, label) {
  const a = before.split('\n');
  const b = after.split('\n');
  const m = a.length;
  const n = b.length;
  // LCS table (files handled by CI Medic are small).
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) { ops.push([' ', a[i]]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push(['-', a[i]]); i++; }
    else { ops.push(['+', b[j]]); j++; }
  }
  while (i < m) { ops.push(['-', a[i]]); i++; }
  while (j < n) { ops.push(['+', b[j]]); j++; }

  // Emit only hunks around changes, with 2 lines of context.
  const changed = ops.map((op, idx) => (op[0] !== ' ' ? idx : -1)).filter((x) => x >= 0);
  if (changed.length === 0) return `--- ${label}\n+++ ${label}\n(no changes)`;
  const keep = new Set();
  for (const idx of changed) {
    for (let k = Math.max(0, idx - 2); k <= Math.min(ops.length - 1, idx + 2); k++) keep.add(k);
  }
  const out = [`--- ${label} (before)`, `+++ ${label} (after)`];
  let inGap = false;
  ops.forEach((op, idx) => {
    if (keep.has(idx)) { out.push(op[0] + op[1]); inGap = false; }
    else if (!inGap) { out.push(' @@ … @@'); inGap = true; }
  });
  return out.join('\n');
}

module.exports = { nowIso, makeRunId, sleep, levenshtein, truncateMiddle, unifiedDiff };
