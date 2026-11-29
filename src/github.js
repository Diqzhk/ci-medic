'use strict';

const { sleep } = require('./util');
const { validateBranchName } = require('./policy');

// ---------------------------------------------------------------------------
// GitHub mode. Read failed workflow logs; propose fixes as a branch + PR.
// Hard rules, enforced here and in policy.js:
//   - never push to, update, or delete an existing branch (esp. the default)
//   - never merge a PR, never force-push
//   - the only writable ref is a new ci-medic/* branch
// fetch is injectable so tests can verify every request the client makes.
// ---------------------------------------------------------------------------

class GitHubClient {
  constructor({ token, fetchImpl = fetch, onEvent = () => {} }) {
    if (!token) throw new Error('GITHUB_TOKEN is required for GitHub mode');
    this.token = token;
    this.fetch = fetchImpl;
    this.onEvent = onEvent;
    this.base = 'https://api.github.com';
  }

  async api(method, apiPath, body) {
    const url = apiPath.startsWith('http') ? apiPath : this.base + apiPath;
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        this.onEvent('tool_call', { tool: 'github.api', method, path: apiPath, attempt });
        const res = await this.fetch(url, {
          method,
          headers: {
            authorization: `Bearer ${this.token}`,
            accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28',
            'content-type': 'application/json',
            'user-agent': 'ci-medic-agent',
          },
          body: body ? JSON.stringify(body) : undefined,
          redirect: 'manual',
        });
        if (res.status >= 500 && attempt < 3) {
          lastErr = new Error(`GitHub API ${res.status}`);
          await sleep(500 * attempt * attempt);
          continue;
        }
        return res;
      } catch (err) {
        lastErr = err;
        if (attempt < 3) { await sleep(500 * attempt * attempt); continue; }
      }
    }
    throw lastErr || new Error('GitHub API request failed');
  }

  async apiJson(method, apiPath, body) {
    const res = await this.api(method, apiPath, body);
    if (res.status < 200 || res.status >= 300) {
      const text = await res.text().catch(() => '');
      throw new Error(`GitHub API ${method} ${apiPath} → ${res.status}: ${text.slice(0, 200)}`);
    }
    return res.json();
  }

  // Fetch the combined log text of all failed jobs of a workflow run.
  // The logs endpoint 302-redirects to a short-lived signed URL; we follow
  // it manually WITHOUT the Authorization header so the token is never sent
  // to the storage host.
  async fetchFailedRunLog(owner, repo, runId) {
    const run = await this.apiJson('GET', `/repos/${owner}/${repo}/actions/runs/${runId}`);
    const jobsData = await this.apiJson('GET', `/repos/${owner}/${repo}/actions/runs/${runId}/jobs?per_page=100`);
    const failedJobs = (jobsData.jobs || []).filter((j) => j.conclusion === 'failure');
    const parts = [];
    for (const job of failedJobs) {
      const res = await this.api('GET', `/repos/${owner}/${repo}/actions/jobs/${job.id}/logs`);
      let logText = '';
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) throw new Error(`No redirect location for job ${job.id} logs`);
        const dl = await this.fetch(location); // no auth header on purpose
        logText = await dl.text();
      } else if (res.status === 200) {
        logText = await res.text();
      } else {
        throw new Error(`Fetching logs for job ${job.id} → ${res.status}`);
      }
      parts.push(`===== job: ${job.name} (id ${job.id}) =====\n${logText}`);
    }
    return { run, failedJobs, log: parts.join('\n') };
  }

  async getFileContent(owner, repo, filePath, ref) {
    const data = await this.apiJson('GET', `/repos/${owner}/${repo}/contents/${filePath}?ref=${encodeURIComponent(ref)}`);
    if (data.type !== 'file' || !data.content) return null;
    return {
      content: Buffer.from(data.content, 'base64').toString('utf8'),
      sha: data.sha,
    };
  }

  async listDir(owner, repo, dirPath, ref) {
    const data = await this.apiJson('GET', `/repos/${owner}/${repo}/contents/${dirPath}?ref=${encodeURIComponent(ref)}`);
    if (!Array.isArray(data)) return [];
    return data.map((e) => e.name);
  }

  // Create branch ci-medic/* + commit the fix files + open a PR.
  // `files` = [{ path, after }] with full new contents.
  async proposePullRequest({ owner, repo, baseBranch, branch, title, body, files }) {
    if (!validateBranchName(branch)) {
      throw new Error(`Refused: branch "${branch}" is outside the ci-medic/* namespace`);
    }
    if (branch === baseBranch) {
      throw new Error('Refused: fix branch must differ from the base branch');
    }
    const baseRef = await this.apiJson('GET', `/repos/${owner}/${repo}/git/ref/heads/${baseBranch}`);
    const baseSha = baseRef.object.sha;
    const baseCommit = await this.apiJson('GET', `/repos/${owner}/${repo}/git/commits/${baseSha}`);

    const treeItems = [];
    for (const f of files) {
      const blob = await this.apiJson('POST', `/repos/${owner}/${repo}/git/blobs`, {
        content: Buffer.from(f.after, 'utf8').toString('base64'),
        encoding: 'base64',
      });
      treeItems.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
    }
    const tree = await this.apiJson('POST', `/repos/${owner}/${repo}/git/trees`, {
      base_tree: baseCommit.tree.sha,
      tree: treeItems,
    });
    const commit = await this.apiJson('POST', `/repos/${owner}/${repo}/git/commits`, {
      message: title,
      tree: tree.sha,
      parents: [baseSha],
    });
    // The ONLY ref write in this codebase: creating a new ci-medic/* ref.
    await this.apiJson('POST', `/repos/${owner}/${repo}/git/refs`, {
      ref: `refs/heads/${branch}`,
      sha: commit.sha,
    });
    const pr = await this.apiJson('POST', `/repos/${owner}/${repo}/pulls`, {
      title,
      body,
      head: branch,
      base: baseBranch,
    });
    return { branch, prUrl: pr.html_url, prNumber: pr.number };
  }
}

module.exports = { GitHubClient };
