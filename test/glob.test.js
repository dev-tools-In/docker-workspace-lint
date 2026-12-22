const test = require('node:test');
const assert = require('node:assert/strict');
const { globToRegExp, ignoreMatcher } = require('../lib/glob');

const matches = (pattern, value) => globToRegExp(pattern).test(value);

test('* stays inside one path segment', () => {
  assert.ok(matches('packages/*', 'packages/ui'));
  assert.ok(!matches('packages/*', 'packages/ui/nested'));
});

test('** crosses segments, including none', () => {
  assert.ok(matches('packages/**', 'packages/a/b'));
  assert.ok(matches('**/package.json', 'package.json'));
  assert.ok(matches('a/**/c', 'a/c'));
  assert.ok(matches('a/**/c', 'a/x/y/c'));
});

test('braces, classes and ? work, and dots are literal', () => {
  assert.ok(matches('{apps,packages}/*', 'apps/web'));
  assert.ok(matches('app[0-9]', 'app1'));
  assert.ok(matches('packag?.json', 'package.json'));
  assert.ok(!matches('package.json', 'packageXjson'));
});

test('.dockerignore ignores children, and a later ! brings files back', () => {
  const ignored = ignoreMatcher('# comment\n/packages\n!packages/ui/package.json\n**/dist\n');
  assert.ok(ignored('packages/a/package.json'));
  assert.ok(!ignored('packages/ui/package.json'));
  assert.ok(ignored('apps/web/dist/x.js'));
  assert.ok(!ignored('package.json'));
});
