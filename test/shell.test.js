const test = require('node:test');
const assert = require('node:assert/strict');
const { commands, parseInstall } = require('../lib/shell');

const install = (text) => commands(text).map(parseInstall).find(Boolean);

test('splits a script into commands and keeps quoted text together', () => {
  assert.deepEqual(commands('cd app && CI=1 npm ci; echo "a && b" | cat'), [['cd', 'app'], ['CI=1', 'npm', 'ci'], ['echo', 'a && b'], ['cat']]);
});

test('recognises installs', () => {
  for (const [text, manager] of [
    ['npm ci', 'npm'], ['CI=true npm --loglevel warn install --omit=dev', 'npm'], ['corepack pnpm i --frozen-lockfile', 'pnpm'],
    ['corepack enable && pnpm install', 'pnpm'], ['yarn', 'yarn'], ['yarn --immutable', 'yarn'], ['yarn install --network-timeout 100000', 'yarn'],
    ['bun install --frozen-lockfile', 'bun'], ['npx pnpm@9 install', 'pnpm'], ['npm ci 2>/dev/null || true', 'npm'],
    ['mise exec -- yarn install --immutable', 'yarn'], ['doppler run -- pnpm install', 'pnpm'],
  ]) assert.equal(install(text)?.manager, manager, text);
});

test('leaves other commands alone', () => {
  for (const text of ['npm install -g pnpm', 'npm i --global corepack', 'npm install express', 'pnpm fetch', 'yarn build', 'yarn add x', 'pnpm add -g turbo',
    'npm run install', 'yarn global add turbo', 'bun run build', 'echo npm ci', 'yarn --version', 'yarn set version 4']) {
    assert.equal(install(text), undefined, text);
  }
});

test('reads filters, folders and modes', () => {
  assert.deepEqual(install('pnpm install --filter web... -F=./apps/api').filters, ['web...', './apps/api']);
  assert.deepEqual(install('npm ci -w web --workspace=api').filters, ['web', 'api']);
  assert.deepEqual(install('pnpm install -w').filters, []);
  assert.deepEqual(install('yarn workspaces focus web api --production').filters, ['web', 'api']);
  assert.equal(install('npm --prefix app ci').dir, 'app');
  assert.equal(install('pnpm -C app install --prod').dir, 'app');
  assert.equal(install('pnpm install -P').production, true);
  assert.equal(install('yarn install --immutable').frozen, true);
});
