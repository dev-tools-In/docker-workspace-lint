const test = require('node:test');
const assert = require('node:assert/strict');
const { lint } = require('../index');
const { project, lines } = require('./helpers');

// web -> ui -> tokens; api -> nothing local; config has no dependencies at all.
const packages = (link) => ({
  'apps/web/package.json': { name: '@x/web', dependencies: { '@x/ui': link, react: '19.0.0' } },
  'apps/api/package.json': { name: '@x/api', dependencies: { express: '5.0.0' } },
  'packages/ui/package.json': { name: '@x/ui', version: '1.0.0', dependencies: { '@x/tokens': link, clsx: '2.0.0' } },
  'packages/tokens/package.json': { name: '@x/tokens', version: '1.0.0', dependencies: { ms: '2.0.0' } },
  'packages/config/package.json': { name: '@x/config', version: '1.0.0' },
});
const repos = {
  pnpm: { 'package.json': { name: 'root' }, 'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - packages/*\n', ...packages('workspace:*') },
  npm: { 'package.json': { name: 'root', workspaces: ['apps/*', 'packages/*'] }, 'package-lock.json': '{}', ...packages('1.0.0') },
  yarn1: { 'package.json': { name: 'root', workspaces: ['apps/*', 'packages/*'] }, 'yarn.lock': '# yarn lockfile v1', ...packages('1.0.0') },
  bun: { 'package.json': { name: 'root', workspaces: ['apps/*', 'packages/*'] }, 'bun.lock': '{}', ...packages('workspace:*') },
  yarn: { 'package.json': { name: 'root', workspaces: ['apps/*', 'packages/*'] }, 'yarn.lock': '__metadata:\n', ...packages('workspace:*') },
};

function run(t, manager, dockerfile, { extra = {}, ...options } = {}) {
  const root = project(t, { ...repos[manager], ...extra, Dockerfile: Array.isArray(dockerfile) ? lines(...dockerfile) : dockerfile });
  return lint({ root, ...options });
}
const missing = (report) => report.findings.flatMap((f) => f.missing.map((m) => m.name)).sort();

const PNPM_HEAD = ['FROM node:24', 'WORKDIR /app', 'COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./'];
const NPM_HEAD = ['FROM node:24', 'WORKDIR /app', 'COPY package.json package-lock.json ./'];
const WEB = 'COPY apps/web/package.json apps/web/';
const UI = 'COPY packages/ui/package.json packages/ui/';
const TOKENS = 'COPY packages/tokens/package.json ./packages/tokens/package.json';

test('pnpm: reports the whole missing dependency chain with a location and reason', (t) => {
  const report = run(t, 'pnpm', [...PNPM_HEAD, WEB, 'RUN pnpm install --frozen-lockfile', 'COPY . .']);
  assert.deepEqual(missing(report), ['@x/tokens', '@x/ui']);
  const [finding] = report.findings;
  assert.equal(finding.file, 'Dockerfile');
  assert.equal(finding.line, 5);
  assert.equal(finding.manager, 'pnpm');
  assert.equal(finding.missing.find((m) => m.name === '@x/ui').reason, '@x/web depends on it');
  assert.deepEqual(finding.fix, { line: 5, lines: ['COPY packages/tokens/package.json packages/tokens/', UI] });
});

test('pnpm: is happy when every needed manifest is there', (t) => {
  const report = run(t, 'pnpm', [...PNPM_HEAD, WEB, UI, TOKENS, 'RUN pnpm install --frozen-lockfile', 'COPY . .']);
  assert.deepEqual(report.findings, []);
  assert.equal(report.installs, 1);
});

test('npm: tolerates a missing dependency manifest, as npm itself does', (t) => {
  assert.deepEqual(missing(run(t, 'npm', [...NPM_HEAD, WEB, 'RUN npm ci', 'COPY . .', 'RUN npm run build -w @x/web'])), []);
});

test('npm: reports a workspace that is used later but was not installed', (t) => {
  const report = run(t, 'npm', [...NPM_HEAD, WEB, 'RUN npm ci', 'COPY . .', 'RUN npm run build --workspace=@x/api']);
  assert.deepEqual(missing(report), ['@x/api']);
  assert.equal(report.findings[0].missing[0].reason, 'used on line 7');
});

test('yarn 1: a missing dependency manifest is reported', (t) => {
  assert.deepEqual(missing(run(t, 'yarn1', [...NPM_HEAD, WEB, UI, 'RUN yarn install --frozen-lockfile'])), ['@x/tokens']);
});

test('yarn 2+: --immutable needs every workspace', (t) => {
  const head = [...NPM_HEAD, WEB, UI, TOKENS];
  assert.deepEqual(missing(run(t, 'yarn', [...head, 'RUN yarn install --immutable'])), ['@x/api', '@x/config']);
  assert.deepEqual(missing(run(t, 'yarn', [...head, 'RUN yarn install'])), []);
});

test('notices use through WORKDIR, cd and a start command', (t) => {
  const head = [...NPM_HEAD, WEB, 'RUN npm ci'];
  for (const use of ['WORKDIR /app/apps/api', 'RUN cd apps/api && node build.js', 'CMD ["node", "apps/api/dist/index.js"]', 'ENTRYPOINT npm --prefix apps/api start']) {
    assert.deepEqual(missing(run(t, 'npm', [...head, use])), ['@x/api'], use);
  }
});

test('does not mistake housekeeping or unrelated copies for use', (t) => {
  const head = [...NPM_HEAD, WEB, 'RUN npm ci'];
  for (const line of ['RUN rm -rf apps/api', 'COPY apps/api/nginx.conf /etc/nginx/nginx.conf', 'COPY packages/config packages/config', 'RUN mkdir -p apps/api && chown node apps/api']) {
    assert.deepEqual(missing(run(t, 'npm', [...head, line])), [], line);
  }
});

test('follows stages: FROM a stage, COPY --from, and use in a later stage', (t) => {
  const deps = ['FROM node:24 AS base', 'WORKDIR /app', 'COPY package.json pnpm-workspace.yaml ./', WEB, UI, TOKENS, 'FROM base AS deps', 'RUN pnpm install --frozen-lockfile'];
  assert.deepEqual(missing(run(t, 'pnpm', deps)), []);
  const used = run(t, 'pnpm', [...deps, 'FROM node:24 AS build', 'WORKDIR /app', 'COPY --from=deps /app/node_modules ./node_modules', 'COPY . .', 'RUN pnpm --filter @x/api build']);
  assert.deepEqual(missing(used), ['@x/api']);
  assert.equal(used.findings[0].line, 8);
  const copied = ['FROM node:24 AS src', 'WORKDIR /src', 'COPY . .', 'FROM node:24', 'WORKDIR /app', 'COPY --from=src /src/ ./', 'RUN pnpm install --frozen-lockfile'];
  assert.deepEqual(missing(run(t, 'pnpm', copied)), []);
});

test('a stage that installs again is judged by its own install', (t) => {
  const report = run(t, 'npm', [...NPM_HEAD.slice(0, 1), 'WORKDIR /app', 'COPY package.json ./', 'RUN npm ci', 'COPY . .', 'RUN npm ci', 'RUN npm run build -w @x/api']);
  assert.deepEqual(missing(report), []);
});

test('filtered installs only need the filtered workspace and its dependencies', (t) => {
  assert.deepEqual(missing(run(t, 'pnpm', [...PNPM_HEAD, 'COPY apps/api/package.json apps/api/', WEB, 'RUN pnpm install --filter @x/api...'])), []);
  assert.deepEqual(missing(run(t, 'pnpm', [...PNPM_HEAD, WEB, UI, 'RUN pnpm install --filter ./apps/web...'])), ['@x/tokens']);
  assert.deepEqual(missing(run(t, 'pnpm', [...PNPM_HEAD, WEB, UI, 'RUN pnpm install --filter web'])), ['@x/tokens']);
  assert.deepEqual(missing(run(t, 'npm', [...NPM_HEAD, 'RUN npm ci -w apps/api'])), ['@x/api']);
});

test('uses build argument defaults and overrides, and only notes unknown ones', (t) => {
  const file = [...PNPM_HEAD, 'ARG APP=web', 'COPY apps/$APP/package.json apps/$APP/', 'RUN pnpm install --filter ./apps/${APP}...'];
  assert.deepEqual(missing(run(t, 'pnpm', file)), ['@x/tokens', '@x/ui']);
  assert.deepEqual(missing(run(t, 'pnpm', file, { buildArgs: { APP: 'api' } })), []);
  const unknown = run(t, 'pnpm', file.map((line) => line.replace('APP=web', 'APP')));
  assert.deepEqual(unknown.findings, []);
  assert.match(unknown.notes[0].message, /\$\{?APP/);
});

test('understands globs, --parents and flattened copies', (t) => {
  const head = [...PNPM_HEAD];
  const tail = ['RUN pnpm install --frozen-lockfile', 'COPY . .', 'RUN pnpm --filter @x/web build'];
  assert.deepEqual(missing(run(t, 'pnpm', [...head, 'COPY --parents apps/*/package.json packages/*/package.json ./', ...tail])), []);
  assert.deepEqual(missing(run(t, 'pnpm', [...head, 'COPY --parents ./**/package.json ./', ...tail])), []);
  // Without --parents, Docker writes every match to the same packages/package.json.
  assert.deepEqual(missing(run(t, 'pnpm', [...head, WEB, 'COPY packages/*/package.json packages/', ...tail])), ['@x/tokens', '@x/ui']);
});

test('a target without a trailing slash becomes a file, so the manifest is still missing', (t) => {
  assert.deepEqual(missing(run(t, 'pnpm', [...PNPM_HEAD, WEB, TOKENS, 'COPY packages/ui/package.json packages/ui', 'RUN pnpm install --frozen-lockfile'])), ['@x/ui']);
});

test('reports manifests that .dockerignore keeps out, and offers no COPY for them', (t) => {
  const report = run(t, 'pnpm', ['FROM node', 'WORKDIR /app', 'COPY . .', 'RUN pnpm install --frozen-lockfile'], { extra: { '.dockerignore': 'packages/ui\n' } });
  assert.deepEqual(missing(report), ['@x/ui']);
  assert.equal(report.findings[0].missing[0].ignored, true);
  assert.equal(report.findings[0].fix, null);
});

test('prefers <Dockerfile>.dockerignore over .dockerignore', (t) => {
  const report = run(t, 'pnpm', ['FROM node', 'WORKDIR /app', 'COPY . .', 'RUN pnpm install --frozen-lockfile'], { extra: { '.dockerignore': 'packages/ui\n', 'Dockerfile.dockerignore': 'node_modules\n' } });
  assert.deepEqual(missing(report), []);
});

test('sees manifests provided by bind mounts', (t) => {
  const mounts = ['package.json', 'pnpm-workspace.yaml', 'apps/web/package.json', 'packages/ui/package.json'].map((f) => `--mount=type=bind,source=${f},target=${f}`);
  const report = run(t, 'pnpm', ['FROM node', 'WORKDIR /app', `RUN ${mounts.join(' ')} pnpm install --frozen-lockfile`]);
  assert.deepEqual(missing(report), ['@x/tokens']);
  assert.equal(report.findings[0].fix, null);
  assert.deepEqual(missing(run(t, 'pnpm', ['FROM node', 'WORKDIR /app', 'RUN --mount=type=bind,target=. pnpm install --frozen-lockfile'])), []);
});

test('says nothing definite about generated files', (t) => {
  const pruned = run(t, 'pnpm', ['FROM node AS p', 'WORKDIR /s', 'COPY . .', 'RUN turbo prune @x/web --docker', 'FROM node', 'WORKDIR /app', 'COPY --from=p /s/out/json/ .', 'RUN pnpm install --frozen-lockfile']);
  assert.deepEqual(pruned.findings, []);
  const collected = run(t, 'pnpm', ['FROM node AS m', 'COPY . /s', 'RUN mkdir /out && cd /s && find . -name package.json -exec cp --parents {} /out \\;',
    ...PNPM_HEAD, WEB, 'COPY --from=m /out ./', 'RUN pnpm install --frozen-lockfile']);
  assert.deepEqual(collected.findings, []);
  assert.equal(collected.notes.length, 1);
});

test('ignores installs that are not at the workspace root', (t) => {
  const report = run(t, 'pnpm', ['FROM node', 'WORKDIR /app', 'COPY apps/web/package.json ./', 'RUN npm install'], {});
  assert.equal(report.installs, 0);
  assert.deepEqual(report.findings, []);
});

test('finds installs in heredocs, after cd, and in exec form', (t) => {
  const head = ['FROM node', 'COPY package.json pnpm-workspace.yaml /app/', 'COPY apps/web/package.json /app/apps/web/', 'COPY packages/ui/package.json /app/packages/ui/'];
  assert.deepEqual(missing(run(t, 'pnpm', [...head, 'RUN <<EOF', 'cd /app', 'pnpm install --frozen-lockfile', 'EOF'])), ['@x/tokens']);
  const report = run(t, 'pnpm', [...head, 'WORKDIR /app', 'RUN ["pnpm", "install"]']);
  assert.deepEqual(missing(report), ['@x/tokens']);
  assert.equal(report.findings[0].fix.lines[0], 'COPY packages/tokens/package.json /app/packages/tokens/');
});

test('pnpm --prod skips devDependencies', (t) => {
  const extra = { 'packages/ui/package.json': { name: '@x/ui', devDependencies: { '@x/tokens': 'workspace:*' } } };
  assert.deepEqual(missing(run(t, 'pnpm', [...PNPM_HEAD, WEB, UI, 'RUN pnpm install --prod'], { extra })), []);
  assert.deepEqual(missing(run(t, 'pnpm', [...PNPM_HEAD, WEB, UI, 'RUN pnpm install'], { extra })), ['@x/tokens']);
});

test('pnpm frozen install links a dependency-free workspace without its manifest', (t) => {
  const extra = { 'apps/web/package.json': { name: '@x/web', dependencies: { '@x/config': 'workspace:*' } } };
  assert.deepEqual(missing(run(t, 'pnpm', [...PNPM_HEAD, WEB, 'RUN pnpm install --frozen-lockfile'], { extra })), []);
  assert.deepEqual(missing(run(t, 'pnpm', [...PNPM_HEAD, WEB, 'RUN pnpm install'], { extra })), ['@x/config']);
});

test('notes a pnpm install that cannot see pnpm-workspace.yaml', (t) => {
  const report = run(t, 'pnpm', ['FROM node', 'WORKDIR /app', 'COPY package.json pnpm-lock.yaml ./', WEB, 'RUN pnpm install']);
  assert.match(report.notes[0].message, /pnpm-workspace\.yaml/);
});

test('strict needs every manifest, and ignore removes some', (t) => {
  const file = [...NPM_HEAD, WEB, 'RUN npm ci'];
  assert.deepEqual(missing(run(t, 'npm', file, { strict: true })), ['@x/api', '@x/config', '@x/tokens', '@x/ui']);
  assert.deepEqual(missing(run(t, 'npm', file, { strict: true, ignore: ['@x/config', 'apps/api'] })), ['@x/tokens', '@x/ui']);
});

test('works out the build context, or takes it from the option', (t) => {
  const nested = { ...Object.fromEntries(Object.entries(repos.pnpm).map(([k, v]) => ['mono/' + k, v])) };
  const file = lines('FROM node', 'WORKDIR /app', 'COPY mono/package.json mono/pnpm-workspace.yaml ./', 'COPY mono/apps/web/package.json apps/web/', 'RUN pnpm install');
  const root = project(t, { ...nested, 'mono/Dockerfile': file });
  const report = lint({ root: root + '/mono', context: root });
  assert.deepEqual(missing(report), ['@x/tokens', '@x/ui']);
  assert.equal(report.findings[0].fix.lines[1], 'COPY mono/packages/ui/package.json packages/ui/');
  // apps/solo is built from its own folder, so its package.json is not the root one.
  const solo = project(t, { ...repos.pnpm, 'apps/solo/package.json': { name: 'solo' }, 'apps/solo/src/a.js': '', 'apps/solo/Dockerfile': lines('FROM node', 'WORKDIR /app', 'COPY package.json ./', 'COPY src ./src', 'RUN pnpm install') });
  assert.equal(lint({ root: solo }).installs, 0);
});

test('finds Dockerfiles by their usual names', (t) => {
  const file = 'FROM node\n';
  const root = project(t, { ...repos.npm, Dockerfile: file, 'docker/web.Dockerfile': file, 'apps/api/Dockerfile.dev': file, 'Dockerfile.dockerignore': '', 'node_modules/x/Dockerfile': file, 'apps/web/Containerfile': file });
  assert.deepEqual(lint({ root }).dockerfiles, ['Dockerfile', 'apps/api/Dockerfile.dev', 'apps/web/Containerfile', 'docker/web.Dockerfile']);
});

test('explains what is wrong when there is nothing to check', (t) => {
  assert.throws(() => lint({ root: project(t, { 'package.json': {} }) }), /No workspaces/);
  assert.throws(() => lint({ root: project(t, repos.npm) }), /No Dockerfile/);
  assert.throws(() => lint({ root: project(t, repos.npm), files: ['nope/Dockerfile'] }), /nope\/Dockerfile/);
});

test('a folder that is only copied gets a note, because another tool may install it', (t) => {
  const report = run(t, 'npm', [...NPM_HEAD, WEB, 'RUN npm ci', 'COPY apps/api ./apps/api', 'RUN make api']);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.notes, [{ file: 'Dockerfile', line: 5, message: '@x/api is copied on line 6, but this install did not see its package.json, so its dependencies are not installed' }]);
});

test('pnpm frozen: a dev dependency matters only when its folder reaches the image', (t) => {
  const extra = { 'apps/web/package.json': { name: '@x/web', devDependencies: { '@x/ui': 'workspace:*' } } };
  const head = [...PNPM_HEAD, WEB, 'RUN pnpm install --frozen-lockfile'];
  assert.deepEqual(missing(run(t, 'pnpm', [...head, 'COPY apps/web apps/web'], { extra })), []);
  assert.deepEqual(missing(run(t, 'pnpm', [...head, 'COPY . .'], { extra })), ['@x/tokens', '@x/ui']);
  assert.deepEqual(missing(run(t, 'pnpm', [...head, 'FROM node', 'WORKDIR /app', 'COPY --from=0 /app/node_modules node_modules', 'COPY . .'], { extra })), ['@x/tokens', '@x/ui']);
});

test('pnpm frozen: a dependency of the root package matters only when its folder reaches the image', (t) => {
  const extra = { 'package.json': { name: 'root', dependencies: { '@x/api': 'workspace:*' } } };
  const head = [...PNPM_HEAD, WEB, UI, TOKENS, 'RUN pnpm install --frozen-lockfile'];
  assert.deepEqual(missing(run(t, 'pnpm', [...head, 'COPY apps/web apps/web'], { extra })), []);
  assert.deepEqual(missing(run(t, 'pnpm', [...head, 'COPY . .'], { extra })), ['@x/api']);
});

test('a filter can name the root package', (t) => {
  const report = run(t, 'pnpm', [...PNPM_HEAD, WEB, 'RUN pnpm install --filter root --filter @x/web']);
  assert.deepEqual(report.notes, []);
  assert.deepEqual(missing(report), ['@x/tokens', '@x/ui']);
});

test('bun: a workspace listed by its exact path must exist', (t) => {
  const head = ['FROM oven/bun', 'WORKDIR /app', 'COPY package.json bun.lock ./', WEB, UI, TOKENS];
  const extra = { 'package.json': { name: 'root', workspaces: ['apps/web', 'apps/api', 'packages/*'] } };
  const report = run(t, 'bun', [...head, 'RUN bun install'], { extra });
  assert.deepEqual(missing(report), ['@x/api']);
  assert.equal(report.findings[0].missing[0].reason, 'listed by path in package.json, which Bun requires');
  assert.deepEqual(missing(run(t, 'bun', [...head, 'RUN bun install'])), []);
});

test('a path belongs to the innermost workspace', (t) => {
  const extra = { 'package.json': { name: 'root', workspaces: ['apps/*', 'apps/api/plugin'] }, 'apps/api/plugin/package.json': { name: '@x/plugin', dependencies: { ms: '2.0.0' } } };
  const report = run(t, 'npm', [...NPM_HEAD, 'COPY apps/api/plugin/package.json apps/api/plugin/', 'RUN npm ci', 'WORKDIR /app/apps/api/plugin', 'CMD ["node", "index.js"]'], { extra });
  assert.deepEqual(missing(report), []);
});

test('installing unzip or tar does not count as unpacking files', (t) => {
  const report = run(t, 'pnpm', ['FROM node', 'RUN apt-get install -y tar xz-utils unzip && apt-get install -y git', ...PNPM_HEAD.slice(1), WEB, UI, 'RUN pnpm install']);
  assert.deepEqual(missing(report), ['@x/tokens']);
  const unpacked = run(t, 'pnpm', ['FROM node', ...PNPM_HEAD.slice(1), WEB, UI, 'RUN tar -xzf files.tgz', 'RUN pnpm install']);
  assert.deepEqual(unpacked.findings, []);
  assert.equal(unpacked.notes.length, 1);
});

test('skips an install in a folder it cannot work out', (t) => {
  const report = run(t, 'pnpm', [...PNPM_HEAD, WEB, UI, TOKENS, 'RUN pnpm install', 'RUN for dir in skills/*; do (cd "$dir" && pnpm install --prod); done'], { strict: true });
  assert.equal(report.installs, 1);
});

test('the same note is printed once', (t) => {
  const report = run(t, 'pnpm', ['FROM node', 'WORKDIR /app', 'COPY package.json ./', 'RUN pnpm install --offline || pnpm install']);
  assert.equal(report.notes.length, 1);
});

test('bun: a frozen install needs every workspace before Bun 1.4', (t) => {
  const file = (image, command = 'bun install --frozen-lockfile') => [`FROM ${image}`, 'WORKDIR /app', 'COPY package.json bun.lock ./', WEB, UI, TOKENS, `RUN ${command}`];
  const old = run(t, 'bun', file('oven/bun:1.3.11-slim'));
  assert.deepEqual(missing(old), ['@x/api', '@x/config']);
  assert.equal(old.findings[0].missing[0].reason, 'Bun before 1.4 needs every workspace with --frozen-lockfile');
  assert.deepEqual(missing(run(t, 'bun', file('oven/bun:1.3.11', 'bun install --frozen-lockfile --filter @x/web'))), ['@x/api', '@x/config']);
  assert.deepEqual(missing(run(t, 'bun', file('oven/bun:1.4.0'))), []);
  assert.deepEqual(missing(run(t, 'bun', file('oven/bun:1'))), []);
  const pinned = { 'package.json': { name: 'root', packageManager: 'bun@1.2.0', workspaces: ['apps/*', 'packages/*'] } };
  assert.deepEqual(missing(run(t, 'bun', file('node:24'), { extra: pinned })), ['@x/api', '@x/config']);
});

test('bun 1.4: a frozen install accepts a missing workspace listed by path', (t) => {
  const extra = { 'package.json': { name: 'root', workspaces: ['apps/web', 'apps/api', 'packages/*'] } };
  assert.deepEqual(missing(run(t, 'bun', ['FROM oven/bun:1.4', 'WORKDIR /app', 'COPY package.json bun.lock ./', WEB, UI, TOKENS, 'RUN bun install --frozen-lockfile'], { extra })), []);
});

test('an ignored workspace does not pull in its dependencies either', (t) => {
  const file = [...PNPM_HEAD, WEB, 'COPY apps/api/package.json apps/api/', 'RUN pnpm install'];
  assert.deepEqual(missing(run(t, 'pnpm', file)), ['@x/tokens', '@x/ui']);
  assert.deepEqual(missing(run(t, 'pnpm', file, { ignore: ['@x/web'] })), []);
});

test('text that only looks like a heredoc does not hide the rest of the Dockerfile', (t) => {
  const tail = [...PNPM_HEAD, WEB, UI, 'RUN pnpm install --frozen-lockfile'];
  for (const line of ['RUN cat <<<hello', 'RUN echo $((1<<FLAGS))', 'RUN echo "a <<b"', 'RUN echo 1 << BITS']) {
    assert.deepEqual(missing(run(t, 'pnpm', ['FROM node', line, ...tail])), ['@x/tokens'], line);
  }
  assert.deepEqual(missing(run(t, 'pnpm', ['FROM node', 'RUN <<END-OF', 'echo hi', 'END-OF', ...tail])), ['@x/tokens']);
  assert.deepEqual(missing(run(t, 'pnpm', [...tail.slice(0, -1), 'RUN <<"END-OF"', 'pnpm install', 'END-OF'])), ['@x/tokens']);
});

test('reads quoted paths in COPY, as Docker does', (t) => {
  const head = ['FROM node', 'WORKDIR /app', 'COPY "package.json" \'pnpm-workspace.yaml\' "./"', 'ARG APP=web', 'COPY "apps/${APP}/package.json" "./apps/$APP/"', UI];
  const report = run(t, 'pnpm', [...head.slice(0, -1), 'RUN pnpm install --frozen-lockfile']);
  assert.deepEqual(missing(report), ['@x/tokens', '@x/ui']);
  assert.equal(report.findings[0].fix.lines[1], 'COPY packages/ui/package.json ./packages/ui/');
  assert.deepEqual(missing(run(t, 'pnpm', [...head, TOKENS, 'RUN pnpm install --frozen-lockfile'])), []);
});

test('finds an install inside sh -c', (t) => {
  for (const command of ['sh -c "pnpm install"', "bash -lc 'corepack enable && pnpm install'", '["/bin/sh", "-c", "pnpm install"]']) {
    const report = run(t, 'pnpm', [...PNPM_HEAD, WEB, UI, `RUN ${command}`]);
    assert.deepEqual(missing(report), ['@x/tokens'], command);
    assert.equal(report.findings[0].command.endsWith('pnpm install'), true);
  }
});

test('a pattern that can never match does not stop the check', (t) => {
  const report = run(t, 'pnpm', [...PNPM_HEAD, WEB, UI, 'RUN pnpm install', 'COPY apps/web/app/[user-id] ./routes/']);
  assert.deepEqual(missing(report), ['@x/tokens']);
});

test('Docker does not expand braces in COPY or .dockerignore', (t) => {
  const copied = run(t, 'pnpm', [...PNPM_HEAD, WEB, TOKENS, 'COPY packages/{ui,config}/package.json packages/ui/', 'RUN pnpm install --frozen-lockfile']);
  assert.deepEqual(missing(copied), ['@x/ui']);
  const ignored = run(t, 'pnpm', [...PNPM_HEAD, WEB, UI, TOKENS, 'RUN pnpm install --frozen-lockfile'], { extra: { '.dockerignore': 'packages/{ui,tokens}\n' } });
  assert.deepEqual(missing(ignored), []);
});

test('reads nested defaults, and notes a variable form it does not know', (t) => {
  const file = (source) => [...PNPM_HEAD, WEB, TOKENS, 'ARG DIR=ui/', 'ARG NAME=ui', `COPY packages/${source}/package.json packages/ui/`, 'RUN pnpm install --frozen-lockfile'];
  assert.deepEqual(run(t, 'pnpm', file('${NOPE:-${NAME}}')).findings, []);
  for (const source of ['${DIR%/}', '${NOPE:-${ALSO_NOPE}}', '${NOPE:-$ALSO_NOPE}']) {
    const report = run(t, 'pnpm', file(source));
    assert.deepEqual(report.findings, [], source);
    assert.equal(report.notes.length, 1, source);
  }
});

test('NODE_ENV=production in front of pnpm install skips devDependencies', (t) => {
  const extra = { 'packages/ui/package.json': { name: '@x/ui', devDependencies: { '@x/tokens': 'workspace:*' } } };
  assert.deepEqual(missing(run(t, 'pnpm', [...PNPM_HEAD, WEB, UI, 'RUN NODE_ENV=production pnpm install'], { extra })), []);
});

test('explains a manifest or an option of the wrong type', (t) => {
  const file = [...PNPM_HEAD, WEB, 'RUN pnpm install'];
  assert.throws(() => run(t, 'pnpm', file, { extra: { 'packages/ui/package.json': 'null' } }), /packages\/ui\/package\.json must contain a JSON object/);
  assert.throws(() => run(t, 'npm', file, { extra: { 'package.json': { workspaces: ['apps/*', 1] } } }), /workspaces in package\.json must be a list of strings/);
  assert.throws(() => run(t, 'pnpm', file, { ignore: '@x/ui' }), /"ignore" must be an array of strings/);
  assert.throws(() => run(t, 'pnpm', file, { files: 'Dockerfile' }), /"files" must be an array of strings/);
  assert.deepEqual(missing(run(t, 'pnpm', file, { buildArgs: null, ignore: null, files: null })), ['@x/tokens', '@x/ui']);
  const report = run(t, 'pnpm', file, { extra: { 'packages/ui/package.json': { name: 5 } }, strict: true });
  assert.ok(missing(report).includes('packages/ui'));
});

test('stays fast with a long Dockerfile and a repetitive pattern', (t) => {
  const deep = 'packages/ui/' + 'a/'.repeat(14) + 'package.json';
  const extra = { [deep]: { name: 'deep' }, 'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - packages/**\n', '.dockerignore': '**/'.repeat(16) + 'zz\n' };
  const start = Date.now();
  const report = run(t, 'pnpm', [...PNPM_HEAD, WEB, UI, TOKENS, 'RUN pnpm install', ...Array(20000).fill('RUN cd apps/web && node a.js')], { extra });
  assert.deepEqual(missing(report), []);
  assert.ok(Date.now() - start < 3000, `took ${Date.now() - start} ms`);
});
