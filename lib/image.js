'use strict';

const { posix } = require('node:path');
const { globToRegExp, ignoreMatcher, isDockerGlob } = require('./glob');
const { expand, expandPath } = require('./dockerfile');
const { commands, parseInstall, parseManagerCall, stripPrefix } = require('./shell');

// Commands that name a folder without needing its dependencies.
const HOUSEKEEPING = new Set(['rm', 'mkdir', 'rmdir', 'chown', 'chmod', 'echo', 'printf', 'cp', 'mv', 'ls', 'ln', 'touch', 'cat', 'test', '[', '[[', 'find', 'sed', 'grep', 'git', 'du', 'export', 'tar']);
const GENERATORS = /^git clone\b|^(?:\S+ )*turbo prune\b|^unzip\b|^tar (?:.* )?-?-?\w*x|^find .*\b(?:cp|mv)\b|^(?:cp|mv)\b.*package\.json/;

const option = (flags, name) => flags.find((flag) => flag.startsWith(`--${name}=`))?.slice(name.length + 3).replace(/^"(.*)"$/, '$1');
const under = (file, folder) => folder === '/' || file === folder || file.startsWith(folder + '/');
const clean = (source) => posix.normalize(source || '.').replace(/^\/+/, '').replace(/\/+$/, '').replace(/^\.$/, '');

// How a COPY source selects a file: null, or the part of the path below the matched file or folder.
function select(source, file) {
  if (source === '') return { rest: file, matched: '' };
  const segments = file.split('/');
  for (let count = 1; count <= segments.length; count++) {
    const prefix = segments.slice(0, count).join('/');
    if (isDockerGlob(source) ? globToRegExp(source, true).test(prefix) : source === prefix) return { rest: segments.slice(count).join('/'), matched: prefix };
  }
  return null;
}

// Follows where the tracked files land in every stage. "tracked" maps a path in the
// build context to an id. Returns stages with a timeline of installs and uses.
function simulate(instructions, { tracked, buildArgs = {} }) {
  const context = [...tracked].map(([file, id]) => ({ file, id }));
  const globals = new Map();
  const stages = [];
  let stage = null;

  const findStage = (name) => stages.find((s) => s !== stage && s.name === name.toLowerCase()) || (/^\d+$/.test(name) ? stages[Number(name)] : undefined);
  const resolve = (target, base = stage.workdir) => posix.resolve('/', base, target);

  // Copies files into "into". Returns how many tracked files each source provided.
  function copy(from, sources, target, { into, parents = false, exclude = [] }) {
    const targetPath = resolve(target);
    const isFolder =
      parents || sources.length > 1 || /(^|\/)\.{0,2}$/.test(target) || sources.some(isDockerGlob) ||
      stage.folders.has(targetPath) || [...stage.files.keys()].some((file) => file.startsWith(targetPath + '/'));
    const excluded = ignoreMatcher(exclude.join('\n'));
    return sources.map((raw) => {
      const pivot = parents ? raw.indexOf('/./') : -1;
      const base = pivot >= 0 ? clean(raw.slice(0, pivot)) : '';
      const source = clean(raw);
      let count = 0;
      for (const { file, id } of from) {
        const hit = select(source, file);
        if (!hit || excluded(file) || (hit.rest && excluded(hit.rest))) continue;
        count++;
        let place;
        if (parents) place = posix.join(targetPath, base ? posix.relative(base, file) : file);
        else if (hit.rest) place = posix.join(targetPath, hit.rest);
        else place = isFolder ? posix.join(targetPath, posix.basename(file)) : targetPath;
        into.set(place, id);
      }
      return count;
    });
  }

  function doCopy(instruction) {
    const expanded = instruction.args.map((arg) => expandPath(arg, stage.vars));
    const target = expanded.pop()?.text;
    if (target === undefined) return;
    const fromName = option(instruction.flags, 'from');
    const unknown = instruction.args.slice(0, -1).filter((_, i) => expanded[i].unknown);
    const sources = expanded.filter((item) => !item.unknown && !/^[a-z]+:\/\/|^git@|<<-?["']?\w/i.test(item.text)).map((item) => item.text);
    if (unknown.length) stage.opaque.push({ folder: '/', why: `${unknown.join(' ')} on line ${instruction.line} has no value` });
    if (!sources.length) return;

    const settings = { into: stage.files, parents: instruction.flags.some((f) => /^--parents(=true)?$/.test(f)), exclude: instruction.flags.filter((f) => f.startsWith('--exclude=')).map((f) => f.slice(10)) };
    if (fromName !== undefined) {
      const source = findStage(expand(fromName, stage.vars).text);
      if (source) stage.sources.add(source);
      const files = source ? [...source.files].map(([file, id]) => ({ file: file.slice(1), id })) : [];
      const counts = copy(files, sources, target, settings);
      counts.forEach((count, i) => {
        const inherited = source?.opaque.some((o) => under(resolve(sources[i], '/'), o.folder) || under(o.folder, resolve(sources[i], '/')));
        if (!count || inherited) stage.opaque.push({ folder: resolve(target), why: `line ${instruction.line} copies files this tool cannot see from ${fromName}` });
      });
      return;
    }

    const counts = copy(context, sources, target, settings);
    if (counts.some(Boolean)) stage.lastManifestCopy = { instruction, workdir: stage.workdir };
    for (const raw of sources) {
      if (isDockerGlob(raw)) continue;
      const source = clean(raw);
      if (source && posix.basename(source) !== 'package.json') stage.timeline.push({ type: 'use', line: instruction.line, copied: source, path: resolve(target) });
    }
  }

  function mountedFiles(instruction) {
    const files = new Map(stage.files);
    let mounted = false;
    for (const flag of instruction.flags.filter((f) => f.startsWith('--mount='))) {
      const settings = Object.fromEntries(flag.slice(8).split(',').map((part) => {
        const at = part.indexOf('=');
        return at < 0 ? [part, 'true'] : [part.slice(0, at), expand(part.slice(at + 1), stage.vars).text];
      }));
      if (settings.type !== undefined && settings.type !== 'bind') continue;
      const target = settings.target ?? settings.dst ?? settings.destination;
      if (!target) continue;
      const source = settings.from ? findStage(settings.from) : null;
      const from = settings.from ? [...(source?.files || [])].map(([file, id]) => ({ file: file.slice(1), id })) : context;
      const before = files.size;
      copy(from, [settings.source ?? settings.src ?? ''], target, { into: files });
      mounted ||= files.size > before;
    }
    return { files, mounted };
  }

  // Replaces "sh -c '...'" with the commands inside it.
  function unwrap(words) {
    const [shell, flag, script] = stripPrefix(words);
    return /(^|\/)(ba|da|a|z)?sh$/.test(shell || '') && /^-\w*c$/.test(flag || '') ? commands(script || '') : [words];
  }

  function scriptOf(instruction) {
    if (instruction.json) return unwrap(instruction.json);
    if (instruction.heredoc !== null && /^(\S*sh(\s+-\w+)*\s+)?<<-?\s*["']?[^\s<"']+["']?\s*$/.test(instruction.value)) return commands(instruction.heredoc);
    return commands(instruction.value).flatMap(unwrap);
  }

  function doCommands(instruction) {
    const isRun = instruction.name === 'RUN';
    const { files, mounted } = isRun ? mountedFiles(instruction) : { files: stage.files, mounted: false };
    let cwd = stage.workdir;
    const use = (details) => details.path !== null && stage.timeline.push({ type: 'use', line: instruction.line, ...details });

    for (const raw of scriptOf(instruction)) {
      const words = raw.map((word) => expand(word, stage.vars).text);
      const bare = stripPrefix(words);
      const place = (target) => (target.startsWith('/') || cwd ? resolve(target, cwd || '/') : null);
      if (bare[0] === 'cd') {
        cwd = !cwd || !bare[1] || /[$`]/.test(bare[1]) ? null : resolve(bare[1], cwd);
        if (cwd) use({ path: cwd });
        continue;
      }
      const install = isRun && parseInstall(words);
      if (install) {
        const folder = install.dir ? place(install.dir) : cwd;
        if (!folder) continue;
        stage.timeline.push({
          type: 'install', line: instruction.line, install, cwd: folder,
          files: new Map(files), opaque: [...stage.opaque], mounted, lastManifestCopy: stage.lastManifestCopy,
          workdir: stage.workdir, production: install.production || stage.vars.get('NODE_ENV') === 'production', stage,
        });
        continue;
      }
      if (isRun && GENERATORS.test(bare.join(' '))) stage.opaque.push({ folder: '/', why: `"${raw.slice(0, 2).join(' ')}" on line ${instruction.line} creates files this tool cannot see` });
      if (!bare.length || HOUSEKEEPING.has(bare[0])) continue;

      const call = parseManagerCall(words);
      if (call) {
        if (call.dir) use({ path: place(call.dir) });
        if (call.manager === 'yarn' && call.words[0] === 'workspace' && call.words[1]) call.filters.push(call.words[1]);
      }
      const filters = call ? call.filters : bare.flatMap((word, i) => (/^--(filter|scope)$/.test(word) ? [bare[i + 1] || ''] : /^--(filter|scope)=/.test(word) ? [word.slice(word.indexOf('=') + 1)] : []));
      for (const filter of filters) use({ filter });
      for (const word of bare) if (!word.startsWith('-') && word.includes('/') && !word.includes('://')) use({ path: place(word) });
    }
  }

  function setVariables(instruction) {
    if (instruction.name === 'ENV' && !/^[A-Za-z_]\w*=/.test(instruction.value)) {
      const [, name, value] = /^(\S+)\s+([\s\S]*)$/.exec(instruction.value) || [];
      if (name) stage.vars.set(name, expand(value, stage.vars).text);
      return;
    }
    for (const word of commands(instruction.value).flat()) {
      const at = word.indexOf('=');
      const name = at < 0 ? word : word.slice(0, at);
      const target = stage ? stage.vars : globals;
      if (instruction.name === 'ARG' && Object.hasOwn(buildArgs, name)) {
        target.set(name, buildArgs[name]);
      } else if (at >= 0) {
        const value = expand(word.slice(at + 1), target);
        if (!value.unknown) target.set(name, value.text);
      } else if (stage && globals.has(name)) {
        target.set(name, globals.get(name));
      }
    }
  }

  for (const instruction of instructions) {
    if (instruction.name === 'FROM') {
      const image = expand(instruction.args[0] || '', globals).text;
      stage = null;
      const parent = findStage(image);
      stage = {
        index: stages.length,
        name: /^as$/i.test(instruction.args[1] || '') ? instruction.args[2]?.toLowerCase() : undefined,
        parent: parent || null,
        sources: new Set(parent ? [parent] : []),
        files: new Map(parent?.files),
        folders: new Set(parent ? parent.folders : ['/']),
        opaque: parent ? [...parent.opaque] : [],
        vars: new Map(parent?.vars),
        workdir: parent ? parent.workdir : '/',
        lastManifestCopy: null,
        timeline: [],
      };
      stages.push(stage);
    } else if (instruction.name === 'ARG' || (instruction.name === 'ENV' && stage)) {
      setVariables(instruction);
    } else if (!stage) {
      continue;
    } else if (instruction.name === 'WORKDIR') {
      stage.workdir = resolve(expand(instruction.value.replace(/^(["'])(.*)\1$/, '$2'), stage.vars).text);
      stage.folders.add(stage.workdir);
      stage.timeline.push({ type: 'use', line: instruction.line, path: stage.workdir });
    } else if (instruction.name === 'COPY' || instruction.name === 'ADD') {
      doCopy(instruction);
    } else if (['RUN', 'CMD', 'ENTRYPOINT'].includes(instruction.name)) {
      doCommands(instruction);
    }
  }
  return stages;
}

module.exports = { simulate, under };
