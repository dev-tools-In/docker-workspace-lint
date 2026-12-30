'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { lint } = require('./lint');

function insertLines(text, fixes) {
  const end = /\r\n/.test(text) ? '\r' : '';
  const lines = text.split('\n');
  let added = 0;
  // From the bottom up, so earlier line numbers stay valid.
  for (const at of [...new Set(fixes.map((fix) => fix.line))].sort((a, b) => b - a)) {
    const extra = [...new Set(fixes.filter((fix) => fix.line === at).flatMap((fix) => fix.lines))];
    lines.splice(at - 1, 0, ...extra.map((line) => line + end));
    added += extra.length;
  }
  return { text: lines.join('\n'), added };
}

// Adds the missing COPY lines, then checks again and returns that second report.
function fix(options = {}) {
  const root = path.resolve(options.root || '.');
  const before = lint(options);
  const fixed = [];
  for (const file of before.dockerfiles) {
    const fixes = before.findings.filter((finding) => finding.file === file && finding.fix).map((finding) => finding.fix);
    if (!fixes.length) continue;
    const target = path.join(root, file);
    const { text, added } = insertLines(fs.readFileSync(target, 'utf8'), fixes);
    fs.writeFileSync(target, text);
    fixed.push({ file, added });
  }
  return { ...(fixed.length ? lint(options) : before), fixed };
}

module.exports = { fix };
