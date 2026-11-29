'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { nowIso } = require('./util');

// Audit trail: one JSON object per line, appended synchronously so the
// trail is complete and ordered even if the process is killed mid-run.
// A human (or a judge) can replay the whole run from this file alone.
class Trace {
  constructor(traceDir, runId) {
    fs.mkdirSync(traceDir, { recursive: true });
    this.runId = runId;
    this.file = path.join(traceDir, `run-${runId}.jsonl`);
    this.seq = 0;
  }

  event(type, data = {}) {
    this.seq += 1;
    const record = { ts: nowIso(), run_id: this.runId, seq: this.seq, type, ...data };
    fs.appendFileSync(this.file, JSON.stringify(record) + '\n', 'utf8');
    return record;
  }
}

module.exports = { Trace };
