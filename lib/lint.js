'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { posix } = path;
const { globToRegExp, ignoreMatcher, isGlob, isDockerGlob } = require('./glob');
const { readWorkspaces, readText } = require('./workspaces');
const { parseDockerfile, unquote } = require('./dockerfile');
const { simulate, under } = require('./image');

const ROOT_ID = 'package.json';
const PNPM_YAML = 'pnpm-workspace.yaml';
const toPosix = (file) => file.split(path.sep).join('/');

function findDockerfiles(root) {
  const found = [];
  const walk = (relative) => {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== '.git') walk(child);
      } else if (/^(Dockerfile|Containerfile)(\..+)?$|\.dockerfile$/i.test(entry.name) && !entry.name.endsWith('.dockerignore')) {
        found.push(child);
      }
    }
  };
  walk('');
  return found.sort();
}

// The context is the workspace root unless more of the COPY sources exist next to the Dockerfile.
function guessContext(root, file, instructions) {
  const own = path.dirname(path.join(root, file));
  const sources = instructions
    .filter((i) => (i.name === 'COPY' || i.name === 'ADD') && !i.flags.some((flag) => flag.startsWith('--from=')))
    .flatMap((i) => i.args.slice(0, -1).map(unquote))
    .filter((source) => !isDockerGlob(source) && !/[$<]|:\/\//.test(source) && posix.normalize(source) !== '.');
  const hits = (folder) => sources.filter((source) => fs.existsSync(path.join(folder, source))).length;
  return hits(own) > hits(root) ? own : root;
}

// Turns a filter such as "web...", "./apps/web" or "@x/*" into workspaces, or null when it cannot.
function resolveFilter(ws, filter) {
  const text = filter.replace(/\.\.\.$/, '').replace(/^\{(.*)\}$/, '$1');
  if (!text || /^!|^\.\.\.|\^|\[|\$/.test(text)) return null;
  const folder = posix.normalize(text).replace(/\/+$/, '');
  if (text === ws.rootPackage.name) return [ws.rootPackage];
  const pick = (test) => {
    const found = ws.packages.filter(test);
    return found.length ? found : null;
  };
  const matches = (value, pattern) => (isGlob(pattern) ? globToRegExp(pattern).test(value) : value === pattern);
  return (
    pick((pkg) => matches(pkg.name, text)) ||
    pick((pkg) => matches(pkg.dir, folder)) ||
    pick((pkg) => pkg.dir.startsWith(folder + '/')) ||
    pick((pkg) => pkg.name.startsWith('@') && matches(pkg.name.split('/')[1], text))
  );
}

function dependencyChain(seeds, follows = () => true) {
  const reasons = new Map();
  const queue = [...seeds];
  const visited = new Set(queue);
  for (const pkg of queue) {
    for (const need of pkg.needs) {
      const { target } = need;
      if (visited.has(target) || !follows(pkg, need)) continue;
      visited.add(target);
      reasons.set(target, `${pkg.dir ? pkg.name : 'the root package.json'} depends on it`);
      queue.push(target);
    }
  }
  return reasons;
}

// Finds which workspaces a stage uses after an install, and which install had to provide them.
function collectUses(stages, ws) {
  const uses = new Map();
  const installsOf = (stage, seen = new Set()) => {
    if (seen.has(stage)) return [];
    seen.add(stage);
    const own = stage.timeline.filter((event) => event.imageRoot);
    return own.length ? own : [...stage.sources].flatMap((source) => installsOf(source, seen));
  };
  for (const stage of stages) {
    const inherited = [...stage.sources].flatMap((source) => installsOf(source));
    const installs = stage.timeline.filter((event) => event.imageRoot);
    let passed = 0;
    stage.timeline.forEach((event) => {
      if (event.imageRoot) passed++;
      if (event.type !== 'use') return;
      const before = installs.slice(0, passed);
      const after = installs.slice(passed);
      const providers = before.length ? before : inherited;
      if (!providers.length) return;
      const provider = providers.at(-1);

      let used = [];
      if (event.filter !== undefined) {
        used = resolveFilter(ws, event.filter) || [];
      } else {
        used = ws.packages.filter((pkg) => {
          if (event.copied !== undefined && !under('/' + event.copied, '/' + pkg.contextDir)) return false;
          return under(event.path, posix.join(provider.imageRoot, pkg.dir));
        });
        // Workspaces can be nested; the path belongs to the innermost one.
        used = used.filter((pkg) => !used.some((other) => other !== pkg && under(other.dir, pkg.dir)));
      }
      for (const pkg of used) {
        if (!pkg.external || [...providers, ...after].some((install) => install.present.has(pkg))) continue;
        if (!uses.has(provider)) uses.set(provider, { run: new Map(), copied: new Map() });
        const { run, copied } = uses.get(provider);
        if (event.copied !== undefined) copied.set(pkg, copied.get(pkg) ?? event.line);
        else if (!run.has(pkg)) run.set(pkg, `used on line ${event.line}`);
      }
    });
  }
  return uses;
}

// Whether the workspace folder ends up in the image of this stage or of one built on it.
function arrivesLater(stages, event, pkg) {
  const manifest = posix.join(event.imageRoot, pkg.dir, 'package.json');
  const buildsOn = (stage, seen = new Set()) => {
    if (stage === event.stage) return true;
    if (seen.has(stage)) return false;
    seen.add(stage);
    return [...stage.sources].some((source) => buildsOn(source, seen));
  };
  return stages.some((stage) => stage.files.get(manifest) === `${pkg.dir}/package.json` && buildsOn(stage));
}

function requiredWorkspaces(event, { ws, stages, used, strict, bunVersion, skipped }) {
  const { install, present, production, manager } = event;
  const everyone = (reason) => new Map(ws.packages.map((pkg) => [pkg, reason]));
  if (strict) return { required: everyone('--strict needs every workspace') };

  const required = new Map();
  const targets = [];
  for (const filter of install.filters) {
    const found = resolveFilter(ws, filter);
    if (!found) return { note: `cannot tell which workspaces the filter "${filter}" selects` };
    targets.push(...found);
    for (const pkg of found) if (pkg !== ws.rootPackage) required.set(pkg, 'named in the install filter');
  }
  const seeds = targets.length ? targets : [ws.rootPackage, ...present];
  // A frozen pnpm install passes without these manifests. Repositories leave out dev-only
  // workspaces on purpose, so those count only when their folder reaches the image.
  const follows = (pkg, { target, dev }) => {
    if (skipped(pkg) || skipped(target)) return false;
    if (manager !== 'pnpm') return true;
    if (dev && production) return false;
    return !install.frozen || (pkg.dir && !dev) || arrivesLater(stages, event, target);
  };
  const reachable = dependencyChain(seeds, follows);
  const add = (pkg, reason) => required.has(pkg) || required.set(pkg, reason);

  if (manager === 'npm') {
    // npm installs the dependencies of a linked workspace from the lockfile, even when its folder is missing.
    for (const [pkg, reason] of used) if (!reachable.has(pkg)) add(pkg, reason);
    return { required };
  }
  const linksWithoutManifest = (pkg) => manager === 'pnpm' && install.frozen && !pkg.external;
  const addChain = (chain) => {
    for (const [pkg, reason] of chain) if (!linksWithoutManifest(pkg)) add(pkg, reason);
  };
  addChain(reachable);
  for (const [pkg, reason] of used) add(pkg, reason);
  addChain(dependencyChain(used.keys(), follows));
  if (manager === 'bun') {
    const old = bunVersion && (bunVersion[0] < 1 || (bunVersion[0] === 1 && bunVersion[1] < 4));
    if (install.frozen && old) for (const [pkg, reason] of everyone('Bun before 1.4 needs every workspace with --frozen-lockfile')) add(pkg, reason);
    if (!install.frozen) for (const pkg of ws.packages) if (pkg.listedByPath) add(pkg, 'listed by path in package.json, which Bun requires');
  }
  if (manager === 'yarn' && install.frozen && !install.focus) for (const [pkg, reason] of everyone('yarn install --immutable needs every workspace')) add(pkg, reason);
  return { required };
}

function buildFix(event, missing) {
  const fixable = missing.filter((pkg) => !pkg.ignored);
  if (event.mounted || !fixable.length) return null;
  const last = event.lastManifestCopy;
  const workdir = last ? last.workdir : event.workdir;
  const lastTarget = unquote(last?.instruction.args.at(-1) || '');
  const flags = last ? last.instruction.flags.filter((flag) => /^--(chown|chmod|link)\b/.test(flag)) : [];
  const lines = fixable.map((pkg) => {
    const target = posix.join(event.imageRoot, pkg.dir);
    const relative = workdir !== '/' && !lastTarget.startsWith('/') && under(target, workdir);
    const to = (relative ? (lastTarget.startsWith('./') ? './' : '') + posix.relative(workdir, target) : target) + '/';
    const from = posix.join(pkg.contextDir, 'package.json');
    const args = /\s/.test(from + to) ? JSON.stringify([from, to]) : `${from} ${to}`;
    return ['COPY', ...flags, args].join(' ');
  });
  return { line: last ? last.instruction.endLine + 1 : event.line, lines };
}

function lintDockerfile(ws, file, options) {
  const text = readText(path.join(ws.root, file));
  if (text === null) throw new Error(`Cannot read ${file}`);
  const instructions = parseDockerfile(text);
  const context = options.context ? path.resolve(options.context) : guessContext(ws.root, file, instructions);
  const ignoreText = readText(path.join(ws.root, file + '.dockerignore')) ?? readText(path.join(context, '.dockerignore')) ?? '';
  const isIgnored = ignoreMatcher(ignoreText);

  const prefix = toPosix(path.relative(context, ws.root));
  const inContext = (relative) => posix.join(prefix, relative);
  const tracked = new Map();
  const track = (relative) => {
    const place = inContext(relative);
    if (!place.startsWith('../') && !isIgnored(place)) tracked.set(place, relative);
  };
  track(ROOT_ID);
  if (fs.existsSync(path.join(ws.root, PNPM_YAML))) track(PNPM_YAML);
  const byManifest = new Map();
  for (const pkg of ws.packages) {
    pkg.contextDir = inContext(pkg.dir);
    byManifest.set(`${pkg.dir}/package.json`, pkg);
    track(`${pkg.dir}/package.json`);
  }

  const stages = simulate(instructions, { tracked, buildArgs: options.buildArgs });
  const findings = [];
  const notes = [];
  const note = (event, message) => {
    if (!notes.some((n) => n.line === event.line && n.message === message)) notes.push({ file, line: event.line, message });
  };
  const installs = [];

  for (const event of stages.flatMap((stage) => stage.timeline).filter((e) => e.type === 'install')) {
    let folder = event.cwd;
    while (event.files.get(posix.join(folder, 'package.json')) !== ROOT_ID && folder !== '/') folder = posix.dirname(folder);
    if (event.files.get(posix.join(folder, 'package.json')) !== ROOT_ID) {
      const hidden = event.opaque.find((o) => under(event.cwd, o.folder));
      if (hidden) note(event, `install not checked: ${hidden.why}`);
      continue;
    }
    event.manager = event.install.manager === 'yarn' ? (ws.manager.startsWith('yarn') ? ws.manager : 'yarn1') : event.install.manager;
    if ((event.manager === 'pnpm') !== (ws.manager === 'pnpm')) {
      note(event, `install not checked: it runs ${event.install.manager}, but the workspaces belong to ${ws.manager}`);
      continue;
    }
    if (event.manager === 'pnpm' && event.files.get(posix.join(folder, PNPM_YAML)) !== PNPM_YAML) {
      const hidden = event.opaque.find((o) => under(folder, o.folder));
      note(event, hidden ? `install not checked: ${hidden.why}` : `${PNPM_YAML} is not in the image, so pnpm installs the root package only`);
      continue;
    }
    event.imageRoot = folder;
    event.present = new Set(ws.packages.filter((pkg) => event.files.get(posix.join(folder, pkg.dir, 'package.json')) === `${pkg.dir}/package.json`));
    installs.push(event);
  }

  const uses = collectUses(stages, ws);
  const skip = new Set(options.ignore);
  // "oven/bun:1.3.11", "bun@1.3" or "bun-v1.3.11" in the Dockerfile, else the pinned version.
  const bunText = /\bbun(?::|@|-v)v?(\d+)\.(\d+)/.exec(text) || /^bun@(\d+)\.(\d+)/.exec(ws.rootPackage.manifest.packageManager || '');
  const bunVersion = bunText && [Number(bunText[1]), Number(bunText[2])];
  const skipped = (pkg) => skip.has(pkg.name) || skip.has(pkg.dir);
  for (const event of installs) {
    const { required, note: problem } = requiredWorkspaces(event, { ws, stages, used: uses.get(event)?.run || new Map(), strict: options.strict, bunVersion, skipped });
    if (problem) {
      note(event, `install not checked: ${problem}`);
      continue;
    }
    const reachable = dependencyChain([ws.rootPackage, ...event.present]);
    for (const [pkg, line] of uses.get(event)?.copied || []) {
      if (required.has(pkg) || skipped(pkg) || (event.manager === 'npm' && reachable.has(pkg))) continue;
      note(event, `${pkg.name} is copied on line ${line}, but this install did not see its package.json, so its dependencies are not installed`);
    }
    const absent = ws.packages.filter((pkg) => required.has(pkg) && !event.present.has(pkg) && !skipped(pkg));
    if (!absent.length) continue;
    const hidden = event.opaque.find((o) => absent.some((pkg) => under(posix.join(event.imageRoot, pkg.dir), o.folder)));
    if (hidden) {
      note(event, `cannot tell if ${absent.map((pkg) => pkg.name).join(', ')} is in the image: ${hidden.why}`);
      continue;
    }
    const missing = absent.map((pkg) => ({ name: pkg.name, dir: pkg.dir, contextDir: pkg.contextDir, reason: required.get(pkg), ignored: isIgnored(`${pkg.contextDir}/package.json`) }));
    const fix = buildFix(event, missing);
    findings.push({
      file, line: event.line, manager: event.install.manager, command: event.install.text,
      missing: missing.map(({ name, dir, reason, ignored }) => ({ name, dir, reason, ignored })), fix,
    });
  }
  return { installs: installs.length, findings, notes };
}

const listOption = (options, name) => {
  const list = options[name] ?? [];
  if (!Array.isArray(list) || !list.every((item) => typeof item === 'string')) throw new TypeError(`"${name}" must be an array of strings`);
  return list;
};

function lint(options = {}) {
  const files = listOption(options, 'files');
  const ignore = listOption(options, 'ignore');
  const root = path.resolve(options.root || '.');
  const ws = readWorkspaces(root);
  if (!ws) throw new Error(`No workspaces found in ${root}. Run this in the folder that has your root package.json, or pass --root.`);
  const dockerfiles = files.length ? [...new Set(files.map((file) => toPosix(path.relative(root, path.resolve(root, file)))))] : findDockerfiles(root);
  if (!dockerfiles.length) throw new Error(`No Dockerfile found in ${root}.`);

  const report = { dockerfiles, workspaces: ws.packages.length, installs: 0, findings: [], notes: [] };
  for (const file of dockerfiles) {
    const result = lintDockerfile(ws, file, { ...options, ignore, buildArgs: options.buildArgs ?? {} });
    report.installs += result.installs;
    report.findings.push(...result.findings);
    report.notes.push(...result.notes);
  }
  return report;
}

module.exports = { lint };
