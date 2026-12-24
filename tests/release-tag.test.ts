import { BRAND } from '../shared/brand.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { announceBuild, buildStartCard } from '../scripts/release/build-start.ts';
import { rulesetCases, tagPolicy, tagRule } from './helpers/release-rules.ts';
import { releaseTarget, requireTagRules, tagCommit } from '../scripts/release/tag.ts';
import { versionEdits } from '../scripts/release/sync-versions.ts';

const workflow = (name: string) => parse(readFileSync('.github/workflows/' + name + '.yml', 'utf8'));
const release = workflow('desktop-release');
const { candidate, release: publish, sync } = release.jobs;
const { validate, package: regular, release_package: trusted } = workflow('desktop-candidate').jobs;
const sha = 'a'.repeat(40);
type Step = { id?: string; run?: string; uses?: string };

test('only canonical stable and test tags select a version and channel', () => {
  assert.deepEqual(releaseTarget('v1.2.3'), { channel: 'stable', version: '1.2.3', prerelease: false });
  assert.deepEqual(releaseTarget('v0.1.4-test.0'), { channel: 'test', version: '0.1.4-test.0', prerelease: true });
  for (const tag of ['1.2.3', 'V1.2.3', 'v1.2', 'v1.2.3-rc.1', 'v1.2.3-test.01', 'v1.2.3+build', 'v01.2.3', 'v1.2.3/next']) {
    assert.throws(() => releaseTarget(tag));
  }
  const target = JSON.stringify({ object: { type: 'commit', sha } });
  assert.equal(tagCommit('v1.2.3', () => target), sha);
  assert.equal(tagCommit('v1.2.3', path => path === 'git/tags/b' ? target :
    JSON.stringify({ object: { type: 'tag', sha: 'b' } })), sha);
  assert.throws(() => tagCommit('v1.2.3', () => JSON.stringify({ object: { type: 'tree', sha } })));
});

test('read-only tag rules must actively cover creation, updates and deletion of this exact tag', () => {
  const tag = 'v0.1.4-test.0';
  const check = (policy: object) => requireTagRules(tag, 'owner/repo', path =>
    JSON.stringify(path.startsWith('rulesets?') ? [tagRule] : policy));
  check(tagPolicy);
  for (const patch of [
    { enforcement: 'evaluate' }, { target: 'branch' }, { id: 8 }, { conditions: {} },
    { conditions: { ref_name: { include: ['refs/tags/beta*'], exclude: [] } } },
    { conditions: { ref_name: { include: ['~ALL'], exclude: ['refs/tags/*-test.*'] } } },
    { conditions: { ref_name: { include: ['~ALL'], exclude: ['refs/tags/[a-z]*'] } } },
    ...tagPolicy.rules.map(rule => ({ rules: tagPolicy.rules.filter(other => other !== rule) })),
  ]) assert.throws(() => check({ ...tagPolicy, ...patch }), /Missing active tag rules/);
  assert.throws(() => requireTagRules(tag, 'owner/repo', () => { throw new Error('HTTP 403'); }), /HTTP 403/);
  assert.throws(() => requireTagRules(tag, 'owner/repo', () => '[]'), /Missing active tag rules/);
  const pages: Record<string, unknown> = {
    'rulesets?includes_parents=true&per_page=100&page=1': Array(100).fill({ ...tagRule, target: 'branch' }),
    'rulesets?includes_parents=true&per_page=100&page=2': [tagRule, { ...tagRule, id: 8 }],
    'rulesets/7?includes_parents=true': { ...tagPolicy, rules: [{ type: 'creation' }] },
    'rulesets/8?includes_parents=true': { ...tagPolicy, id: 8, rules: tagPolicy.rules.slice(1) },
  };
  requireTagRules(tag, 'owner/repo', path => JSON.stringify(pages[path]));
});

test('push and recovery require the same protected tag before dispatch and again before signing', t => {
  assert.deepEqual(release.on.push, { tags: ['v*'] });
  assert.equal(release.on.workflow_dispatch.inputs.tag.required, true);
  assert.equal(release.on.workflow_dispatch.inputs.prerelease, undefined);
  assert.match(candidate.if, /github.ref_type == 'tag'/);
  for (const name of ['desktop-release', 'desktop-candidate', 'desktop-install-check', 'release-sync']) {
    assert.doesNotMatch(JSON.stringify(workflow(name)), /ref_protected/i);
  }
  assert.match(candidate.if, /github.event.created && !github.event.deleted && !github.event.forced/);
  assert.equal(publish.needs, 'candidate');
  assert.equal(publish.environment, "${{ !inputs.dry_run && 'desktop-production-release' || '' }}");
  assert.equal(publish.env.PRERELEASE, '${{ needs.candidate.outputs.prerelease }}');
  assert.equal(sync.needs, 'release');
  const delivery = workflow('release-sync').jobs.sync;
  const recheck = delivery.steps.find((s: Step) => s.run?.includes('requireTagRules'));
  assert.match(recheck.run, /git merge-base --is-ancestor/);
  assert.match(recheck.run, /git rev-parse --verify/);
  assert.equal(recheck.env.GH_TOKEN, '${{ github.token }}');
  const dir = mkdtempSync(join(tmpdir(), 'release-ref-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Emulate the checkout without creating any tag or contacting a remote.
  writeFileSync(join(dir, 'git'), `#!/bin/sh
case "$1" in
  merge-base) [ "$*" = "merge-base --is-ancestor $GITHUB_SHA refs/remotes/origin/main" ] && [ "$ANCESTOR" = true ] ;;
  rev-parse) echo "${sha}" ;;
  branch) echo "$COLLISION" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(dir, 'gh'), `#!/bin/sh
[ "$1" = api ] || exit 1
[ "$RULES" != unavailable ] || exit 1
case "$2" in
  ${rulesetCases}
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const install = workflow('desktop-install-check').jobs;
  assert.equal(install.verify.needs, 'baseline');
  for (const job of [candidate, validate, install.baseline]) {
    const checkout = job.steps.find((s: Step) => s.uses?.startsWith('actions/checkout@'));
    if (job === install.baseline) assert.match(checkout.with['fetch-depth'], /ref_type == 'tag' && '0'/);
    else assert.equal(checkout.with['fetch-depth'], 0);
    const cwd = mkdtempSync(join(dir, 'sparse-'));
    for (const path of checkout.with['sparse-checkout'].trim().split('\n')) {
      cpSync(path, join(cwd, path), { recursive: true });
    }
    const gate = job.steps.find((s: Step) => s.run?.includes('git merge-base'));
    assert.equal(gate.env.GH_TOKEN, '${{ github.token }}');
    assert.ok(job.steps.indexOf(gate) > job.steps.indexOf(checkout));
    const check = (env: NodeJS.ProcessEnv) => spawnSync('bash', ['-eo', 'pipefail', '-c', gate.run], {
      cwd, env: { PATH: dir + ':' + dirname(process.execPath) + ':/usr/bin:/bin', ANCESTOR: 'true', GITHUB_REF_PROTECTED: 'false', GITHUB_SHA: sha, GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_REF: 'refs/tags/v0.1.4', GITHUB_REF_NAME: 'v0.1.4', GITHUB_OUTPUT: join(dir, 'output'),
        SIGNING_READY: 'true', REQUESTED_TAG: 'v0.1.4', CANDIDATE_CHANNEL: 'stable', ...env },
    });
    assert.equal(check({}).status, 0);
    for (const change of [{ ANCESTOR: 'false' }, { GITHUB_REF_PROTECTED: 'true', RULES: 'unavailable' }, { GITHUB_SHA: 'b'.repeat(40) },
      { GITHUB_REF: 'refs/heads/v0.1.4' }, { REQUESTED_TAG: 'v0.1.5' }, { COLLISION: 'origin/v0.1.4' }, { CANDIDATE_CHANNEL: 'test' }]) {
      assert.notEqual(check(change).status, 0, JSON.stringify(change));
    }
  }
});

const build = candidate.steps.find((s: Step) => s.id === 'build');
function runBuild(env: NodeJS.ProcessEnv = {}) {
  const stub = `exec 3>&2
  retries=0
  node() { echo "$*" >&3; return 1; }
  sleep() { retries=$((retries + 1)); }
  timeout() { shift; "$@"; }
  gh() {
    echo "$*" >&3
    case "$*" in
      "api repos/owner/repo/actions/runs/"*)
        if [[ "$2" == */runs/"$DELAY_ID?"* && "$retries" -lt "$FAILURES" ]]; then
          echo "$ERROR" >&2
          return "$LOOKUP_STATUS"
        fi
        return 0 ;;
      api*) [[ "$*" == *"X-GitHub-Api-Version: 2022-11-28 -F return_run_details=true "* ]] || return 1 ;;
      "run watch "*)
        if [[ "$3" == "$DELAY_ID" && "$retries" -lt "$FAILURES" ]]; then
          echo "failed to get run: HTTP 404: Not Found" >&2
          return 1
        fi
        [[ "$3" != "$FAILED_RUN" ]] || return 1
        return 0 ;;
    esac
    case "$*" in
      *desktop-candidate.yml/dispatches*) echo 123 ;;
      *desktop-install-check.yml/dispatches*) echo 456 ;;
      *) return 1 ;;
    esac
  }`;
  return spawnSync('bash', ['-eo', 'pipefail', '-c', stub + '\n' + build.run], {
    encoding: 'utf8', timeout: 5000, env: {
      GITHUB_REPOSITORY: 'owner/repo', GITHUB_OUTPUT: '/dev/null', CHANNEL: 'stable', DRY_RUN: 'false',
      GITHUB_REF_NAME: env.CHANNEL === 'test' ? 'v0.1.4-test.0' : 'v0.1.4',
      ERROR: 'gh: Not Found (HTTP 404)', LOOKUP_STATUS: '1', FAILURES: '1', ...env,
    },
  });
}

test('dispatch follows returned run IDs and only rehearses stable upgrades', () => {
  assert.equal(build.env.CHANNEL, '${{ steps.target.outputs.channel }}');
  assert.ok(candidate.steps.indexOf(build) > candidate.steps.findIndex((s: Step) => s.id === 'target'));
  const stable = runBuild();
  assert.equal(stable.status, 0, stable.stderr);
  assert.match(stable.stderr, /ref=v0.1.4 .*inputs\[update_channel\]=stable.*inputs\[include_mac_x64\]=true/);
  assert.match(stable.stderr, /watch 123 .*--exit-status[\s\S]*inputs\[candidate_run\]=123[\s\S]*watch 456 .*--exit-status/);
  const preview = runBuild({ CHANNEL: 'test' });
  assert.equal(preview.status, 0);
  assert.match(preview.stderr, /ref=v0\.1\.4-test\.0 .*inputs\[update_channel\]=test/);
  assert.doesNotMatch(preview.stderr, /install-check/);
  assert.equal(runBuild({ DRY_RUN: 'true', EXISTING_ID: '123' }).stderr, '');
  assert.notEqual(runBuild({ DRY_RUN: 'true' }).status, 0);
});

test('a new run can return 404 before it becomes visible without a second dispatch', () => {
  for (const id of ['123', '456']) {
    const result = runBuild({ DELAY_ID: id });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr.match(/desktop-candidate.yml\/dispatches/g)?.length, 1);
    assert.equal(result.stderr.match(/desktop-install-check.yml\/dispatches/g)?.length, 1);
    assert.equal(result.stderr.match(new RegExp('actions/runs/' + id, 'g'))?.length, 2);
    assert.equal(result.stderr.match(/run watch/g)?.length, 2);
  }
});

test('persistent 404 stops before watch and identifies the run and last lookup error', () => {
  const result = runBuild({ DELAY_ID: '123', FAILURES: '999' });
  assert.equal(result.status, 1);
  assert.equal(result.stderr.match(/\/dispatches/g)?.length, 1);
  assert.equal(result.stderr.match(/actions\/runs\/123/g)?.length, 12);
  assert.doesNotMatch(result.stderr, /run watch/);
  assert.match(result.stderr, /run 123 .*attempt 12\/12.*HTTP 404/);
  assert.equal(result.stderr.match(/^gh: gh: Not Found \(HTTP 404\)$/gm)?.length, 1);
});

test('unknown lookup errors preserve diagnostics without executing workflow commands', () => {
  const error = '::warning::first\r\n::error::second\r::notice::third\n  unexpected response';
  const result = runBuild({ DELAY_ID: '123', ERROR: error });
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stderr, /\r/);
  assert.deepEqual(result.stderr.split('\n').filter(line => line.startsWith('gh: ') || line.startsWith('::')), [
    'gh: ::warning::first', 'gh: ::error::second', 'gh: ::notice::third', 'gh:   unexpected response',
    '::error::Cannot read run 123 (attempt 1/12): gh api exited 1',
  ]);
});

test('HTTP 403 logs the original diagnostic before the controlled annotation', () => {
  const result = runBuild({ DELAY_ID: '123', ERROR: 'Resource not accessible by integration (HTTP 403)' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^gh: Resource not accessible by integration \(HTTP 403\)\n::error::Cannot read run 123 \(attempt 1\/12\): HTTP 403$/m);
});

test('temporary DNS errors retry silently up to the lookup limit', () => {
  for (const reason of ['no such host', 'server misbehaving']) {
    const error = 'dial tcp: lookup api.github.com: ' + reason;
    const recovered = runBuild({ DELAY_ID: '456', ERROR: error });
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.equal(recovered.stderr.match(/actions\/runs\/456/g)?.length, 2);
    assert.ok(!recovered.stderr.includes(error));
    const failed = runBuild({ DELAY_ID: '456', ERROR: error, FAILURES: '999' });
    assert.equal(failed.status, 1);
    assert.equal(failed.stderr.match(/actions\/runs\/456/g)?.length, 12);
    assert.equal(failed.stderr.split('\n').filter(line => line === 'gh: ' + error).length, 1);
    assert.doesNotMatch(failed.stderr, /run watch 456/);
  }
});

test('only transient lookup errors delay watch', () => {
  for (const error of ['gh: Bad Gateway (HTTP 502)', 'dial tcp: i/o timeout', 'connection reset by peer', 'Get "https://example.test": EOF', '']) {
    const result = runBuild({ DELAY_ID: '456', ERROR: error, LOOKUP_STATUS: error ? '1' : '124' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr.match(/actions\/runs\/456/g)?.length, 2);
    assert.equal(result.stderr.match(/desktop-install-check.yml\/dispatches/g)?.length, 1);
  }
  for (const error of ['gh: Forbidden (HTTP 403)', 'gh: Bad credentials (HTTP 401)', 'unexpected response']) {
    const result = runBuild({ DELAY_ID: '123', ERROR: error });
    assert.equal(result.status, 1);
    assert.equal(result.stderr.match(/actions\/runs\/123/g)?.length, 1);
    assert.doesNotMatch(result.stderr, /run watch|install-check/);
  }
});

test('a failed watch delegates to the guarded retry helper without redispatching', () => {
  for (const id of ['123', '456']) {
    const result = runBuild({ FAILED_RUN: id });
    assert.equal(result.status, 1);
    assert.equal(result.stderr.match(/\/dispatches/g)?.length, id === '123' ? 1 : 2);
    assert.equal(result.stderr.match(new RegExp('run watch ' + id, 'g'))?.length, 1);
    assert.ok(result.stderr.includes('scripts/release/retry-unacquired.ts ' + id));
  }
});

test('each platform injects the tag into eleven manifests before building and retains dependency pins', () => {
  const changes = versionEdits('.', 'v91.2.3-test.0');
  assert.equal(changes.size, 11);
  for (const [file, text] of changes) {
    const old = JSON.parse(readFileSync(file, 'utf8'));
    old.version = '91.2.3-test.0';
    if (file.endsWith('package-lock.json')) old.packages[''].version = old.version;
    if (file.endsWith('marketplace.json')) old.plugins.find((p: { name: string }) => p.name === 'opentv').version = old.version;
    assert.deepEqual(JSON.parse(text), old, file);
  }
  for (const job of [regular, trusted]) {
    assert.equal(job.needs, 'validate');
    assert.match(job.environment, /windows-signing/);
    assert.match(job.environment, /macos-signing/);
    const inject = job.steps.findIndex((s: Step) => s.run?.includes('sync-versions.ts "$RELEASE_TAG"'));
    assert.ok(inject >= 0 && inject < job.steps.findIndex((s: { name: string }) => s.name === 'Build application'));
    assert.equal(job.steps[inject].if, "github.ref_type == 'tag' || inputs.rehearsal_sha != ''");
    assert.equal(job.steps[inject].env.RELEASE_TAG, '${{ inputs.rehearsal_tag || github.ref_name }}');
    const restore = job.steps.findIndex((s: Step) => s.id === 'electron_r2');
    assert.ok(restore >= 0 && restore < inject);
    assert.ok(job.steps[restore].env.ELECTRON_KEY.includes("hashFiles('desktop/package-lock.json')"));
  }
});

test('stable packaging requires curated notes before best-effort notification and both package jobs', () => {
  const check = validate.steps.find((step: Step) => step.id === 'changelog');
  const notify = validate.steps.find((step: Step) => step.run?.includes('webhook: process.env.WEBHOOK'));
  assert.equal(check.if, validate.outputs.attest);
  assert.match(check.if, /steps.tag.outcome == 'success'/);
  assert.equal(check['continue-on-error'], undefined);
  assert.match(notify.if, /steps.changelog.outcome == 'success'.*FEISHU_DESKTOP_NOTIFY_ENABLED/);
  assert.equal(notify['continue-on-error'], true);
  assert.equal(notify.env.WEBHOOK, sync.secrets.FEISHU_DESKTOP_NOTIFY_WEBHOOK);
  assert.equal(notify.env.SIGNING_SECRET, sync.secrets.FEISHU_DESKTOP_NOTIFY_SECRET);
  assert.ok(validate.steps.indexOf(check) < validate.steps.indexOf(notify));
  for (const job of [regular, trusted]) assert.equal(job.needs, 'validate');
});

test('start cards link to the tagged changelog, remove internal IDs and truncate safe summaries', () => {
  const body = (item: string) => '# Release\n<!-- feishu-summary -->\n- ' + item + '\n<!-- /feishu-summary -->';
  const notes = readFileSync('docs/release-notes/v0.1.3.md', 'utf8');
  const { card } = buildStartCard('v0.1.3', notes);
  assert.equal(card.schema, '2.0');
  assert.equal(card.header.template, 'wathet');
  assert.equal(card.header.title.content, BRAND.displayName + ' v0.1.3 正式版开始打包');
  const text = card.body.elements[0].content;
  assert.equal(text.match(/^- /gm)?.length, 6);
  assert.ok(text.includes('https://github.com/' + BRAND.repositorySlug + '/blob/v0.1.3/docs/release-notes/v0.1.3.md'));
  for (const missing of ['', '# Notes\n## Fixes\n- **Fallback**', body('PR #12'), body('')]) {
    assert.throws(() => buildStartCard('v0.1.4', missing), /notes_path|feishu-summary/);
  }
  assert.throws(() => buildStartCard('v0.1.4-test.0', notes));
  const ordinary = buildStartCard('v0.1.4', body('Run 3 tasks together and run 2.5 times faster.'));
  assert.match(ordinary.card.body.elements[0].content, /Run 3 tasks together and run 2\.5 times faster/);
  const long = body('Fixed PR #42 OPENTV-123 Actions run 1234 run #321 run 123456789 commit abcdefa a1b2c3d ' + 'x'.repeat(80));
  const shortened = buildStartCard('v0.1.4', long).card.body.elements[0].content;
  assert.match(shortened, /Fixed x+…/);
  assert.doesNotMatch(shortened, /#42|OPENTV|run|1234|abcdefa|a1b2c3d/);
  assert.equal(shortened.match(/\/blob\//g)?.length, 1);
});

test('invalid delivery configuration warns without aborting a validated build', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  await announceBuild('v0.1.3', { webhook: 'invalid' });
  assert.match(warn.mock.calls[0].arguments[0], /::warning::Feishu build notification failed/);
});

test('start card rejects an invalid tag before trying to read a git blob', async () => {
  await assert.rejects(announceBuild('../v1.2.3'), /Expected vX.Y.Z/);
});
