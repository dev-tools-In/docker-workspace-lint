#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { parseArgs } = require('node:util');
const { lint, fix } = require('../index');
const { version } = require('../package.json');

const HELP = `docker-workspace-lint ${version}

Find workspace package.json files your Dockerfile forgets to COPY before install.

Usage: docker-workspace-lint [Dockerfile ...] [options]

Without file names, every Dockerfile in the repository is checked.

  --fix               add the missing COPY lines
  --strict            require every workspace manifest before each install
  --ignore <name>     skip a workspace, by name or folder (repeatable)
  --build-arg <A=b>   value for a build argument (repeatable)
  --root <folder>     workspace root (default: current folder)
  --context <folder>  Docker build context (default: worked out per Dockerfile)
  --json              print the report as JSON
  -v, --version       print the version
  -h, --help          print this help

Exit codes: 0 no problems, 1 problems found, 2 could not run.
`;

const count = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;

function print(report) {
  const out = [];
  for (const { file, added } of report.fixed || []) out.push(`Added ${count(added, 'COPY line')} to ${file}`, '');
  for (const finding of report.findings) {
    out.push(`${finding.file}:${finding.line}  ${finding.command}`);
    out.push(`  ${count(finding.missing.length, 'workspace manifest')} missing before this install:`);
    const width = Math.max(...finding.missing.map((item) => item.name.length));
    for (const item of finding.missing) out.push(`    ${item.name.padEnd(width)}  ${item.reason}${item.ignored ? ` (${item.dir}/package.json is excluded by .dockerignore)` : ''}`);
    if (finding.fix) out.push(`  Add before line ${finding.fix.line}:`, ...finding.fix.lines.map((line) => `    ${line}`));
    out.push('');
  }
  for (const note of report.notes) out.push(`note: ${note.file}:${note.line}  ${note.message}`);
  if (report.notes.length) out.push('');
  const problems = report.findings.reduce((sum, finding) => sum + finding.missing.length, 0);
  out.push(`Checked ${count(report.installs, 'workspace install')} in ${count(report.dockerfiles.length, 'Dockerfile')}. ${problems ? `Found ${count(problems, 'missing manifest')}.` : 'No missing manifests.'}`);
  console.log(out.join('\n'));
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      fix: { type: 'boolean' },
      strict: { type: 'boolean' },
      json: { type: 'boolean' },
      ignore: { type: 'string', multiple: true },
      'build-arg': { type: 'string', multiple: true },
      root: { type: 'string' },
      context: { type: 'string' },
      version: { type: 'boolean', short: 'v' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return process.stdout.write(HELP);
  if (values.version) return console.log(version);

  const buildArgs = {};
  for (const pair of values['build-arg'] || []) {
    const at = pair.indexOf('=');
    if (at < 1) throw new Error(`--build-arg needs NAME=value, got "${pair}"`);
    buildArgs[pair.slice(0, at)] = pair.slice(at + 1);
  }
  const root = path.resolve(values.root || '.');
  const report = (values.fix ? fix : lint)({
    root,
    files: positionals.map((file) => path.resolve(file)),
    context: values.context,
    strict: values.strict,
    ignore: values.ignore,
    buildArgs,
  });
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else print(report);
  process.exitCode = report.findings.length ? 1 : 0;
}

try {
  main();
} catch (error) {
  console.error(`docker-workspace-lint: ${error.message}`);
  process.exitCode = 2;
}
