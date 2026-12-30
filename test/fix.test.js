const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { lint, fix } = require('../index');
const { project, lines } = require('./helpers');

const repo = {
  'package.json': { name: 'root' },
  'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - packages/*\n',
  'apps/web/package.json': { name: 'web', dependencies: { ui: 'workspace:*' } },
  'packages/ui/package.json': { name: 'ui', dependencies: { ms: '2.0.0' } },
};
const broken = lines('FROM node AS deps', 'WORKDIR /app', 'COPY package.json pnpm-workspace.yaml ./', 'COPY --chown=node:node apps/web/package.json ./apps/web/', 'RUN pnpm install --frozen-lockfile', 'COPY . .');
const read = (root) => fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
const cli = (cwd, ...args) => spawnSync(process.execPath, [path.join(__dirname, '../bin/docker-workspace-lint.js'), ...args], { cwd, encoding: 'utf8' });

test('inserts the line after the other manifests, in the same style', (t) => {
  const root = project(t, { ...repo, Dockerfile: broken });
  const report = fix({ root });
  assert.equal(read(root), broken.replace('RUN pnpm', 'COPY --chown=node:node packages/ui/package.json ./packages/ui/\nRUN pnpm'));
  assert.deepEqual(report.fixed, [{ file: 'Dockerfile', added: 1 }]);
  assert.deepEqual(report.findings, []);
});

test('keeps CRLF line endings and changes nothing on a second run', (t) => {
  const root = project(t, { ...repo, Dockerfile: broken.replace(/\n/g, '\r\n') });
  fix({ root });
  const once = read(root);
  assert.equal(once.split('\r\n').length, once.split('\n').length);
  assert.deepEqual(fix({ root }).fixed, []);
  assert.equal(read(root), once);
});

test('fixes two stages in one file', (t) => {
  const root = project(t, { ...repo, Dockerfile: broken + broken.replace('AS deps', 'AS prod') });
  assert.equal(fix({ root }).fixed[0].added, 2);
  assert.deepEqual(lint({ root }).findings, []);
});

test('cli prints the finding and the line to add, and exits 1', (t) => {
  const result = cli(project(t, { ...repo, Dockerfile: broken }));
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Dockerfile:5/);
  assert.match(result.stdout, /ui\s+web depends on it/);
  assert.match(result.stdout, /COPY --chown=node:node packages\/ui\/package\.json \.\/packages\/ui\//);
});

test('cli --fix repairs the file and exits 0', (t) => {
  const root = project(t, { ...repo, Dockerfile: broken });
  const result = cli(root, '--fix');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Added 1 COPY line to Dockerfile/);
  assert.equal(cli(root).status, 0);
});

test('cli --json prints the report', (t) => {
  const result = cli(project(t, { ...repo, Dockerfile: broken }), '--json');
  assert.equal(JSON.parse(result.stdout).findings[0].missing[0].dir, 'packages/ui');
  assert.equal(result.status, 1);
});

test('cli takes files, --root, --ignore and --build-arg', (t) => {
  const root = project(t, { ...repo, Dockerfile: broken, 'ok.Dockerfile': 'FROM node\n' });
  assert.equal(cli(root, 'ok.Dockerfile').status, 0);
  assert.equal(cli(root, '--ignore', 'ui').status, 0);
  assert.equal(cli(path.dirname(root), '--root', path.basename(root)).status, 1);
  assert.equal(cli(root, '--build-arg', 'A=b', '--strict').status, 1);
});

test('cli exits 2 with a message for bad input', (t) => {
  const root = project(t, { 'package.json': {} });
  for (const [args, message] of [[['--nope'], /--nope/], [[], /No workspaces/], [['--root'], /--root/]]) {
    const result = cli(root, ...args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr, /at .*\.js:\d+/);
  }
  assert.match(cli(root, '--help').stdout, /Usage/);
  assert.equal(cli(root, '--version').stdout.trim(), require('../package.json').version);
});

test('adds each line once when a Dockerfile is named twice', (t) => {
  const root = project(t, { ...repo, Dockerfile: broken });
  const report = fix({ root, files: ['Dockerfile', './Dockerfile'] });
  assert.deepEqual(report.fixed, [{ file: 'Dockerfile', added: 1 }]);
  assert.deepEqual(report.dockerfiles, ['Dockerfile']);
  assert.equal(read(root).match(/packages\/ui\/package\.json/g).length, 1);
});

test('leaves the other lines alone when line endings are mixed', (t) => {
  const mixed = broken.replace('\n', '\r\n');
  const root = project(t, { ...repo, Dockerfile: mixed });
  fix({ root });
  assert.equal(read(root).replace(/COPY --chown=node:node packages.*\r?\n/, ''), mixed);
});
