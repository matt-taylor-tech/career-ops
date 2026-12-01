// fetch-jd.mjs must end with process.exitCode, never process.exit(), once a
// request has run: on Windows, Node 24 aborts on process.exit() right after a
// request (nodejs/node#56645; the numbers are in fetch-jd.mjs). A local server
// never triggered the abort (HTTP or HTTPS, a gzipped body, an answer delayed
// up to 1.5 s), so these tests don't wait for it. The preload stubs fetch and
// turns any process.exit() call into exit 99, which fails on every platform.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { describeSpawn } from './helpers/describe-spawn.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const POSTING = 'https://job-boards.greenhouse.io/fictional-employer/jobs/12345';

const WORKDAY_POSTING = 'https://fictional.wd1.myworkdayjobs.com/External/job/Remote/Fixture-Engineer_R123';

function runFetchJd(preloadBody, posting = POSTING) {
  const dir = mkdtempSync(join(tmpdir(), 'fetch-jd-exit-'));
  try {
    const preload = join(dir, 'preload.mjs');
    // The child checks the host with its own DNS before fetch runs; a fixed
    // answer keeps the stubbed status in charge offline.
    writeFileSync(preload, `import { writeSync } from 'node:fs';
import { setHostResolver } from ${JSON.stringify(pathToFileURL(join(ROOT, 'liveness-browser.mjs')).href)};
setHostResolver(async () => ['93.184.216.34']);
const exit = process.exit;
process.exit = (code) => { writeSync(2, 'process.exit called with ' + code + '\\n'); exit(99); };
${preloadBody}`);
    return spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, join(ROOT, 'fetch-jd.mjs'), posting],
      // Either variable set in the caller's shell makes the page fetch miss
      // before the stubbed status is read.
      { cwd: ROOT, encoding: 'utf8', timeout: 20000, env: { ...process.env, CAREER_OPS_NO_DNS_CACHE: '', NODE_USE_ENV_PROXY: '' } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('a miss exits 1, silently, without calling process.exit', () => {
  const result = runFetchJd(`globalThis.fetch = async () => new Response('', { status: 500 });`);
  assert.equal(result.status, 1, describeSpawn(result));
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

test('a posting page answering 404 exits 3 as closed, without calling process.exit', () => {
  const result = runFetchJd(`globalThis.fetch = async () => new Response('', { status: 404 });`);
  assert.equal(result.status, 3, describeSpawn(result));
  assert.equal(result.stdout, 'CLOSED_POSTING HTTP 404');
  assert.equal(result.stderr, '');
});

test('an error after the request exits 1 with its message, without calling process.exit', () => {
  // A hit whose JD cannot be written: main() rejects after its request, which
  // is what sends it to the catch handler.
  const result = runFetchJd(`globalThis.fetch = async () => new Response(JSON.stringify({ title: 'Fixture Engineer', content: '<p>Builds fixtures.</p>' }));
process.stdout.write = () => { throw new Error('stdout closed'); };`);
  assert.equal(result.status, 1, describeSpawn(result));
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'fetch-jd: unexpected error — stdout closed\n');
});

// Workday: the per-job CXS endpoint, read through the provider transport
// (#7785) — which keeps this test's fetch stub in charge.
const workdayStub = (info) => `globalThis.fetch = async (u) => {
  if (!String(u).includes('/wday/cxs/fictional/External/job/Remote/Fixture-Engineer_R123')) return new Response('', { status: 500 });
  return new Response(JSON.stringify({ jobPostingInfo: ${JSON.stringify(info)} }), { headers: { 'content-type': 'application/json' } });
};`;

test('a live Workday posting prints its JD from the CXS API and exits 0', () => {
  const result = runFetchJd(workdayStub({ title: 'Fixture Engineer', jobDescription: '<p>Runs fixture servers.</p>', location: 'Remote', jobReqId: 'R123', canApply: true }), WORKDAY_POSTING);
  assert.equal(result.status, 0, describeSpawn(result));
  assert.match(result.stdout, /^Fixture Engineer\n\n/);
  assert.match(result.stdout, /Req ID: R123/);
  assert.match(result.stdout, /Runs fixture servers\./);
});

test('a Workday posting with canApply: false exits 3 as closed', () => {
  const result = runFetchJd(workdayStub({ title: 'Fixture Engineer', jobDescription: '<p>Runs fixture servers.</p>', canApply: false }), WORKDAY_POSTING);
  assert.equal(result.status, 3, describeSpawn(result));
  assert.equal(result.stdout, 'CLOSED_POSTING Workday canApply: false');
});
