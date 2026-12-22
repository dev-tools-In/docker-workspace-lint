const test = require('node:test');
const assert = require('node:assert/strict');
const { readWorkspaces } = require('../lib/workspaces');
const { project, lines } = require('./helpers');

const names = (ws) => ws.packages.map((p) => p.name).sort();
const edges = (ws, name) => ws.packages.find((p) => p.name === name).needs.map((n) => n.name).sort();

test('reads npm workspaces with globs and negation', (t) => {
  const root = project(t, {
    'package.json': { workspaces: ['packages/*', '!packages/old'] },
    'packages/a/package.json': { name: 'a' },
    'packages/old/package.json': { name: 'old' },
    'packages/a/node_modules/x/package.json': { name: 'x' },
    'packages/no-manifest/readme.md': '',
  });
  const ws = readWorkspaces(root);
  assert.deepEqual(names(ws), ['a']);
  assert.equal(ws.packages[0].dir, 'packages/a');
  assert.equal(ws.manager, 'npm');
});

test('reads the object form of workspaces', (t) => {
  const root = project(t, {
    'package.json': { workspaces: { packages: ['./libs/a/'] } },
    'libs/a/package.json': { name: 'a' },
  });
  assert.deepEqual(names(readWorkspaces(root)), ['a']);
});

test('reads pnpm-workspace.yaml lists with comments and quotes', (t) => {
  const root = project(t, {
    'package.json': {},
    'pnpm-workspace.yaml': lines('# top', 'packages:', "  - 'apps/*' # apps", '  - "libs/**"', '', "  - '!**/fixtures/**'", 'catalog:', '  - nope/*'),
    'apps/web/package.json': { name: 'web' },
    'libs/deep/er/package.json': { name: 'deep' },
    'libs/fixtures/f/package.json': { name: 'fixture' },
    'nope/n/package.json': { name: 'n' },
  });
  const ws = readWorkspaces(root);
  assert.deepEqual(names(ws), ['deep', 'web']);
  assert.equal(ws.manager, 'pnpm');
});

test('reads an inline pnpm package list', (t) => {
  const root = project(t, {
    'package.json': {},
    'pnpm-workspace.yaml': "packages: ['apps/*', libs/a]\n",
    'apps/web/package.json': { name: 'web' },
    'libs/a/package.json': { name: 'a' },
  });
  assert.deepEqual(names(readWorkspaces(root)), ['a', 'web']);
});

test('pnpm links workspace: specs only, unless linkWorkspacePackages is on', (t) => {
  const files = {
    'package.json': {},
    'pnpm-workspace.yaml': 'packages:\n  - p/*\n',
    'p/a/package.json': { name: 'a', dependencies: { b: 'workspace:*' }, devDependencies: { c: '^1.0.0' } },
    'p/b/package.json': { name: 'b', version: '1.0.0' },
    'p/c/package.json': { name: 'c', version: '1.0.0' },
  };
  assert.deepEqual(edges(readWorkspaces(project(t, files)), 'a'), ['b']);
  files['.npmrc'] = 'link-workspace-packages=true\n';
  assert.deepEqual(edges(readWorkspaces(project(t, files)), 'a'), ['b', 'c']);
});

test('other managers link a matching version and fetch the rest', (t) => {
  const root = project(t, {
    'package.json': { workspaces: ['p/*'] },
    'yarn.lock': '# yarn lockfile v1\n',
    'p/a/package.json': { name: 'a', dependencies: { b: '^1.2.0', c: '2.0.0', d: '*' } },
    'p/b/package.json': { name: 'b', version: '1.4.0' },
    'p/c/package.json': { name: 'c', version: '1.0.0' },
    'p/d/package.json': { name: 'd' },
  });
  const ws = readWorkspaces(root);
  assert.equal(ws.manager, 'yarn1');
  assert.deepEqual(edges(ws, 'a'), ['b', 'd']);
});

test('tells Yarn 2+ from Yarn 1', (t) => {
  const base = { 'p/a/package.json': { name: 'a' } };
  const berry = readWorkspaces(project(t, { ...base, 'package.json': { workspaces: ['p/*'] }, 'yarn.lock': '__metadata:\n  version: 8\n' }));
  const pinned = readWorkspaces(project(t, { ...base, 'package.json': { workspaces: ['p/*'], packageManager: 'yarn@4.5.0' } }));
  assert.equal(berry.manager, 'yarn');
  assert.equal(pinned.manager, 'yarn');
});

test('returns null when the folder is not a workspace root', (t) => {
  assert.equal(readWorkspaces(project(t, { 'package.json': { name: 'solo' } })), null);
});

test('names the file when a manifest is not valid JSON', (t) => {
  const root = project(t, { 'package.json': { workspaces: ['p/*'] }, 'p/a/package.json': '{ nope' });
  assert.throws(() => readWorkspaces(root), /p\/a\/package\.json is not valid JSON/);
});
