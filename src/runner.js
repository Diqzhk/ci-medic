'use strict';

const { spawn } = require('node:child_process');

const MAX_LOG_BYTES = 2_000_000; // hard cap so a runaway build cannot flood memory/disk

// Run a build command in a directory, capturing combined stdout+stderr.
// - Enforces a wall-clock timeout (child is killed, run marked timedOut).
// - Polls the kill switch while running; a trip kills the child at once so
//   pending work is cancelled, not finished.
// - Output is decoded as UTF-8 with replacement, so non-UTF8 garbage in a
//   log can never crash the agent.
function runCommand({ cmd, cwd, timeoutMs = 30000, killSwitch = null, env = {} }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const chunks = [];
    let captured = 0;
    let truncated = false;
    let timedOut = false;
    let killed = false;

    // The build must behave as if launched from a plain shell. In
    // particular, strip test-runner internals: if CI Medic itself runs
    // under `node --test`, an inherited NODE_TEST_CONTEXT would make a
    // nested `node --test` build silently report to the outer runner and
    // exit 0 regardless of failures — a wrong "green" is the worst outcome.
    const childEnv = { ...process.env, ...env };
    delete childEnv.NODE_TEST_CONTEXT;
    delete childEnv.NODE_TEST_WORKER_ID;
    for (const [k, v] of Object.entries(env)) {
      if (v === null) delete childEnv[k];
    }

    // detached: the child becomes a process-group leader so a kill takes
    // down the WHOLE tree (shell → npm → node), not just the shell. Killing
    // only the shell would leave the actual build running and its stdio
    // pipes open, which would also delay the 'close' event until it exits.
    const child = spawn(cmd, {
      shell: true,
      cwd,
      env: childEnv,
      windowsHide: true,
      detached: true,
    });

    const killTree = () => {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
    };

    const append = (buf) => {
      if (captured >= MAX_LOG_BYTES) { truncated = true; return; }
      const room = MAX_LOG_BYTES - captured;
      const slice = buf.length > room ? buf.subarray(0, room) : buf;
      chunks.push(slice);
      captured += slice.length;
      if (buf.length > room) truncated = true;
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);

    const poller = killSwitch
      ? setInterval(() => {
          if (killSwitch.isTripped()) {
            killed = true;
            killTree();
          }
        }, 150)
      : null;

    let settled = false;
    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (poller) clearInterval(poller);
      const log = Buffer.concat(chunks).toString('utf8');
      resolve({
        exitCode,
        log,
        durationMs: Date.now() - started,
        timedOut,
        killed,
        truncated,
      });
    };

    child.on('error', () => finish(127));
    child.on('close', (code) => finish(code === null ? 1 : code));
  });
}

module.exports = { runCommand, MAX_LOG_BYTES };
