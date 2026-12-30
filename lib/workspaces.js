'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { globToRegExp } = require('./glob');

const SKIP = new Set(['node_modules', '.git', 'bower_components']);

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EISDIR' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

function readManifest(root, relative) {
  const text = readText(path.join(root, relative));
  if (text === null) return null;
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw new Error(`${relative} is not valid JSON`);
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error(`${relative} must contain a JSON object`);
  return manifest;
}

// Reads only the top-level "packages" list, the one part of the file this tool needs.
function pnpmPackages(text) {
  const lines = text.split(/\r?\n/).map((line) => line.replace(/(^|\s)#.*$/, ''));
  const start = lines.findIndex((line) => /^["']?packages["']?\s*:/.test(line));
  if (start < 0) return [];
  const unquote = (value) => value.trim().replace(/^(['"])(.*)\1$/, '$2');
  let inline = lines[start].replace(/^[^:]*:/, '').trim();
  if (inline.startsWith('[')) {
    for (let i = start + 1; !inline.includes(']') && i < lines.length; i++) inline += lines[i];
    return inline.replace(/^\[|\].*$/g, '').split(',').map(unquote).filter(Boolean);
  }
  const found = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) continue;
    const item = /^\s*-\s+(.+)$/.exec(line);
    if (!item) break;
    found.push(unquote(item[1]));
  }
  return found;
}

function manifestFolders(root) {
  const found = [];
  const walk = (relative) => {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP.has(entry.name)) walk(child);
      } else if (entry.name === 'package.json' && relative) {
        found.push(relative);
      }
    }
  };
  walk('');
  return found.sort();
}

function detectManager(root, manifest) {
  const pinned = /^(npm|pnpm|yarn|bun)@(\d+)?/.exec(manifest.packageManager || '');
  if (pinned) return pinned[1] === 'yarn' && pinned[2] === '1' ? 'yarn1' : pinned[1];
  const has = (file) => fs.existsSync(path.join(root, file));
  if (has('pnpm-workspace.yaml') || has('pnpm-lock.yaml')) return 'pnpm';
  if (has('.yarnrc.yml')) return 'yarn';
  const yarnLock = readText(path.join(root, 'yarn.lock'));
  if (yarnLock !== null) return /^__metadata:/m.test(yarnLock) ? 'yarn' : 'yarn1';
  if (has('bun.lock') || has('bun.lockb')) return 'bun';
  return 'npm';
}

// Good enough for the ranges people write between workspaces. Anything unusual counts as a match.
function mayMatch(range, version) {
  const wanted = /^([\^~]|>=)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(range.trim());
  const actual = /^(\d+)\.(\d+)\.(\d+)/.exec(version || '');
  if (!wanted || !actual) return true;
  const want = wanted.slice(2).map((part) => (part === undefined ? undefined : Number(part)));
  const have = actual.slice(1).map(Number);
  const order = have.map((part, i) => part - (want[i] ?? 0)).find((difference) => difference !== 0) ?? 0;
  const same = (count) => want.slice(0, count).every((part, i) => part === undefined || part === have[i]);
  switch (wanted[1]) {
    case '>=': return order >= 0;
    case '~': return order >= 0 && same(2);
    case '^': return order >= 0 && same(want[0] > 0 ? 1 : want[1] > 0 ? 2 : 3);
    default: return same(3);
  }
}

function linkPackages(all, linksPlainRanges) {
  const byName = new Map(all.map((pkg) => [pkg.name, pkg]));
  for (const pkg of all) {
    const { dependencies, optionalDependencies, devDependencies } = pkg.manifest;
    const seen = new Set();
    for (const [group, dev] of [[dependencies, false], [optionalDependencies, false], [devDependencies, true]]) {
      for (const [name, rawSpec] of Object.entries(group || {})) {
        pkg.external = true;
        const spec = String(rawSpec);
        // "alias": "workspace:real-name@*"
        const alias = /^workspace:(@?[^@]+)@/.exec(spec);
        const target = byName.get(alias ? alias[1] : name);
        if (!target || target === pkg || seen.has(target)) continue;
        if (/^(workspace|link|file|portal):/.test(spec) || (linksPlainRanges && !/^[a-z+]+:/i.test(spec) && mayMatch(spec, target.version))) {
          seen.add(target);
          pkg.needs.push({ name: target.name, target, dev });
        }
      }
    }
  }
}

const nameOf = (manifest) => (typeof manifest.name === 'string' ? manifest.name : '');

function readWorkspaces(root) {
  const manifest = readManifest(root, 'package.json');
  if (!manifest) return null;
  const manager = detectManager(root, manifest);
  const pnpmYaml = readText(path.join(root, 'pnpm-workspace.yaml'));

  const declared = Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces?.packages;
  const globs = manager === 'pnpm' && pnpmYaml !== null ? pnpmPackages(pnpmYaml) : declared;
  if (!Array.isArray(globs) || !globs.length) return null;
  if (!globs.every((glob) => typeof glob === 'string')) throw new Error('workspaces in package.json must be a list of strings');

  const rules = globs.map((glob) => {
    const negated = glob.startsWith('!');
    return { negated, regexp: globToRegExp(glob.slice(negated ? 1 : 0).replace(/^(\.?\/)+/, '').replace(/\/+$/, '')) };
  });
  const selected = manifestFolders(root).filter((folder) => {
    if (rules.some((rule) => rule.negated && rule.regexp.test(folder))) return false;
    return rules.some((rule) => !rule.negated && rule.regexp.test(folder));
  });

  const literal = new Set(globs.map((glob) => glob.replace(/^(\.?\/)+/, '').replace(/\/+$/, '')));
  const packages = selected.map((dir) => {
    const own = readManifest(root, `${dir}/package.json`);
    return { name: nameOf(own) || dir, dir, listedByPath: literal.has(dir), version: own.version, manifest: own, needs: [], external: false };
  });
  const rootPackage = { name: nameOf(manifest) || '.', dir: '', version: manifest.version, manifest, needs: [], external: true };

  const pnpmLinks =
    /^\s*link-workspace-packages\s*=\s*(true|deep)/m.test(readText(path.join(root, '.npmrc')) || '') ||
    /^linkWorkspacePackages\s*:\s*(true|deep)/m.test(pnpmYaml || '');
  linkPackages([rootPackage, ...packages], manager !== 'pnpm' || pnpmLinks);

  return { root, manager, packages, rootPackage };
}

module.exports = { readWorkspaces, readText };
