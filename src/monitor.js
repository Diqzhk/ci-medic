'use strict';

// Live monitoring: a real-time terminal stream of what the agent is doing
// and why — current step, tool calls, decisions, policy verdicts — printed
// as it happens, not after the fact. The same events land in the JSONL
// audit trace for later replay.
class Monitor {
  constructor(out = process.stdout) {
    this.out = out;
    this.stepCount = 0;
  }

  _line(tag, msg) {
    const time = new Date().toISOString().slice(11, 19);
    this.out.write(`[${time}] ${tag} ${msg}\n`);
  }

  step(msg) { this.stepCount += 1; this._line(`[STEP ${this.stepCount}]`, msg); }
  tool(name, msg) { this._line(`[TOOL ${name}]`, msg); }
  diag(msg) { this._line('[DIAG] ', msg); }
  decision(msg) { this._line('[DECIDE]', msg); }
  policy(msg) { this._line('[POLICY]', msg); }
  fix(msg) { this._line('[FIX]  ', msg); }
  warn(msg) { this._line('[WARN] ', msg); }
  kill(msg) { this._line('[KILL] ', msg); }
  done(msg) { this._line('[DONE] ', msg); }
}

module.exports = { Monitor };
