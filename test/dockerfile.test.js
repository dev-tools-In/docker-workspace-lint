const test = require('node:test');
const assert = require('node:assert/strict');
const { parseDockerfile, expand } = require('../lib/dockerfile');
const { lines } = require('./helpers');

test('joins continued lines, skips comments and keeps line numbers', () => {
  const list = parseDockerfile(lines('# syntax=docker/dockerfile:1', 'from node AS base', 'RUN npm ci \\', '  # why', '', '  && npm test', 'WORKDIR /app'));
  assert.deepEqual(list.map((i) => [i.name, i.line, i.endLine]), [['FROM', 2, 2], ['RUN', 3, 6], ['WORKDIR', 7, 7]]);
  assert.match(list[1].value, /npm ci\s+&& npm test/);
});

test('splits flags from COPY arguments, in shell and JSON form', () => {
  const [a, b] = parseDockerfile(lines('COPY --chown=node:node --link a b/ c/', 'COPY ["my dir/a", "b/"]'));
  assert.deepEqual(a.flags, ['--chown=node:node', '--link']);
  assert.deepEqual(a.args, ['a', 'b/', 'c/']);
  assert.deepEqual(b.args, ['my dir/a', 'b/']);
});

test('reads heredocs and does not treat their lines as instructions', () => {
  const list = parseDockerfile(lines('RUN <<EOF', 'npm ci', 'COPY not an instruction', 'EOF', 'COPY <<-"X" /app/file', 'FROM text', '\tX', 'USER node'));
  assert.deepEqual(list.map((i) => i.name), ['RUN', 'COPY', 'USER']);
  assert.match(list[0].heredoc, /npm ci/);
  assert.equal(list[2].line, 8);
});

test('honours the escape directive and CRLF files', () => {
  const list = parseDockerfile('# escape=`\r\nRUN npm ci `\r\n  --quiet\r\nWORKDIR C:\\app\r\n');
  assert.equal(list.length, 2);
  assert.match(list[0].value, /npm ci\s+--quiet/);
});

test('expands variables and reports the ones without a value', () => {
  const vars = new Map([['APP', 'web'], ['EMPTY', '']]);
  assert.deepEqual(expand('apps/${APP}/$APP', vars), { text: 'apps/web/web', unknown: false });
  assert.deepEqual(expand('${NOPE:-api}/${EMPTY:-x}/${APP:+y}', vars), { text: 'api/x/y', unknown: false });
  assert.equal(expand('apps/$NOPE', vars).unknown, true);
});
