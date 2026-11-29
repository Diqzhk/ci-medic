'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { GitHubClient } = require('../src/github');
const { refineDiagnosis } = require('../src/llm');

function fakeResponse({ status = 200, json = null, text = '', headers = {} }) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    json: async () => json,
    text: async () => text,
  };
}

test('github: failed-run logs are fetched per failed job, token NOT sent to the log download host', async () => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (url.endsWith('/actions/runs/42')) return fakeResponse({ json: { id: 42, head_sha: 'abc123' } });
    if (url.includes('/actions/runs/42/jobs')) {
      return fakeResponse({
        json: {
          jobs: [
            { id: 7, name: 'build', conclusion: 'failure' },
            { id: 8, name: 'lint', conclusion: 'success' },
          ],
        },
      });
    }
    if (url.includes('/actions/jobs/7/logs')) {
      return fakeResponse({ status: 302, headers: { location: 'https://storage.example/log.txt' } });
    }
    if (url === 'https://storage.example/log.txt') {
      return fakeResponse({ text: "Error: Cannot find module './config'" });
    }
    throw new Error('unexpected URL ' + url);
  };

  const client = new GitHubClient({ token: 'test-token', fetchImpl });
  const { failedJobs, log } = await client.fetchFailedRunLog('octo', 'app', 42);
  assert.equal(failedJobs.length, 1);
  assert.ok(log.includes("Cannot find module './config'"));
  // The download to the storage host must carry no Authorization header.
  const dl = calls.find((c) => c.url === 'https://storage.example/log.txt');
  assert.ok(!dl.opts.headers || !dl.opts.headers.authorization);
  // Logs of the successful job were never requested.
  assert.ok(!calls.some((c) => c.url.includes('/jobs/8/logs')));
});

test('github: PR proposal creates only a ci-medic/* branch and never touches the base ref', async () => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url, method: opts.method || 'GET', body });
    if (url.includes('/git/ref/heads/main')) return fakeResponse({ json: { object: { sha: 'baseSha' } } });
    if (url.includes('/git/commits/baseSha')) return fakeResponse({ json: { tree: { sha: 'treeSha' } } });
    if (url.endsWith('/git/blobs')) return fakeResponse({ json: { sha: 'blobSha' } });
    if (url.endsWith('/git/trees')) return fakeResponse({ json: { sha: 'newTreeSha' } });
    if (url.endsWith('/git/commits')) return fakeResponse({ json: { sha: 'commitSha' } });
    if (url.endsWith('/git/refs')) return fakeResponse({ status: 201, json: { ref: body.ref } });
    if (url.endsWith('/pulls')) return fakeResponse({ status: 201, json: { html_url: 'https://github.com/octo/app/pull/3', number: 3 } });
    throw new Error('unexpected URL ' + url);
  };

  const client = new GitHubClient({ token: 'test-token', fetchImpl });
  const pr = await client.proposePullRequest({
    owner: 'octo', repo: 'app', baseBranch: 'main', branch: 'ci-medic/fix-1',
    title: 'fix', body: 'body',
    files: [{ path: 'src/main.js', after: 'fixed content' }],
  });
  assert.equal(pr.prNumber, 3);

  const refWrites = calls.filter((c) => c.url.endsWith('/git/refs'));
  assert.equal(refWrites.length, 1);
  assert.equal(refWrites[0].body.ref, 'refs/heads/ci-medic/fix-1');
  // No call may update or delete an existing ref (no PATCH/DELETE on refs at all).
  assert.ok(!calls.some((c) => c.method === 'PATCH' || c.method === 'DELETE'));
  const prCall = calls.find((c) => c.url.endsWith('/pulls'));
  assert.equal(prCall.body.base, 'main');
  assert.equal(prCall.body.head, 'ci-medic/fix-1');
});

test('github: proposing a PR onto a non-ci-medic branch is refused in code', async () => {
  const client = new GitHubClient({
    token: 'test-token',
    fetchImpl: async () => { throw new Error('network must not be reached'); },
  });
  await assert.rejects(
    () => client.proposePullRequest({
      owner: 'octo', repo: 'app', baseBranch: 'main', branch: 'main',
      title: 'x', body: 'y', files: [{ path: 'a.js', after: 'b' }],
    }),
    /Refused/,
  );
});

test('llm: refinement degrades gracefully with no keys and with a dead endpoint', async () => {
  const diagnosis = { kind: 'unknown', summary: 'x' };
  assert.equal(await refineDiagnosis(diagnosis, 'log', {}), null);
  const dead = { OPENAI_BASE_URL: 'http://127.0.0.1:1/v1', LLM_API_KEY: 'nope' };
  assert.equal(await refineDiagnosis(diagnosis, 'log', dead), null);
});
