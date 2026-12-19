import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { stringify as stringifyYaml } from 'yaml';
import { CREATOR_SCHEMAS } from '../src/server/creator/CreatorSchemas.js';
import { buildSchemaCatalog } from '../src/server/shared/SchemaCatalog.js';
import { writeAgentSourcesFixture } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

// Repository-root script, independent of the directory the tests run from.
const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../scripts/check-creator-coverage.mjs');
const digest = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const put = async (root, relative, content) => {
  const target = path.join(root, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
};

test('creator release gate resolves current guides, schemas, Actions, source, tests and image evidence', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'creator-release-gate-'));
  const guide = '# Creator guide\n';
  const source = 'export const ready = true;\n';
  const proof = 'assert.ok(true);\n';
  const action = 'id: foo\n';
  const schema = buildSchemaCatalog(CREATOR_SCHEMAS, 'project').schemas.project;
  const discovery = 'os-cfg create inventory';
  await put(root, 'project/docs/ai-agent/create.md', guide);
  await put(root, 'src/service.js', source);
  await put(root, 'tests/proof.test.js', proof);
  await put(root, 'mkosi.extra/usr/share/appmage/automation/actions/foo.yaml', action);
  await put(root, 'project/docs/ai-agent/manifest.json', JSON.stringify({ version: '0.2.0', topics: [{ id: 'agent.create', path: 'create.md' }] }));
  await writeAgentSourcesFixture(root, { cli: { commands: [{ path: 'create inventory' }] } });
  await put(root, 'mkosi.extra/usr/share/appmage/automation/manifest.yaml', stringifyYaml({ artifacts: [{ kind: 'action', id: 'foo', path: 'actions/foo.yaml', digest: digest(action) }] }));
  const evidence = { discovery, schema: 'project', action: 'system:foo', guide: 'agent.create', source: 'src/service.js', tests: 'tests/proof.test.js', permissions: 'read', releaseImage: 'project/creator/evidence/proof.json' };
  const coverage = { schemaVersion: 1, release: '0.2.0', maturity: 'frozen', artifactKinds: [{ kind: 'web-app', status: 'supported', notes: 'qualified' }], jobs: [{ id: 'creator.app.test', artifactKind: 'web-app', phase: 'test', priority: 'essential', status: 'verified', evidence }] };
  await put(root, 'project/creator/reviewed-essential-jobs.json', JSON.stringify({ schemaVersion: 1, release: '0.2.0', essentialJobIds: ['creator.app.test'], digest: digest(JSON.stringify(['creator.app.test'])) }));
  const releaseResult = { schemaVersion: 1, release: '0.2.0', jobId: 'creator.app.test', status: 'passed', imageDigest: digest('image'), permission: 'read', evidenceDigests: { discovery: digest(discovery), schema: digest(JSON.stringify(schema)), action: digest(action), guide: digest(guide), source: digest(source), tests: digest(proof) } };
  await put(root, evidence.releaseImage, JSON.stringify(releaseResult));
  await put(root, 'project/creator/coverage.yaml', stringifyYaml(coverage));
  const run = () => execFileSync(process.execPath, [script, '--release', '--repository-root', root], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(run(), /0 release blocker/);

  coverage.jobs[0].evidence.guide = 'agent.missing';
  await put(root, 'project/creator/coverage.yaml', stringifyYaml(coverage));
  assert.throws(run, error => /unknown immutable guide agent.missing/.test(error.stderr));
  coverage.jobs[0].evidence.guide = 'agent.create';
  releaseResult.evidenceDigests.tests = digest('stale test');
  await put(root, evidence.releaseImage, JSON.stringify(releaseResult));
  await put(root, 'project/creator/coverage.yaml', stringifyYaml(coverage));
  assert.throws(run, error => /stale tests digest/.test(error.stderr));
  releaseResult.evidenceDigests.tests = digest(proof);
  await put(root, evidence.releaseImage, JSON.stringify(releaseResult));
  await put(root, 'mkosi.extra/usr/share/appmage/automation/actions/foo.yaml', 'id: changed\n');
  assert.throws(run, error => /stale Action digest/.test(error.stderr));
  await put(root, 'mkosi.extra/usr/share/appmage/automation/actions/foo.yaml', action);
  coverage.jobs[0].priority = 'advanced';
  await put(root, 'project/creator/coverage.yaml', stringifyYaml(coverage));
  assert.throws(run, error => /Reviewed essential-job roster differs/.test(error.stderr));
});
