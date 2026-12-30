'use strict';

// Splits a shell script into commands, each a list of words. Quotes are removed.
function commands(script) {
  const result = [];
  let words = [];
  let word = null;
  let quote = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length) result.push(words);
    words = [];
  };
  for (let i = 0; i < script.length; i++) {
    const char = script[i];
    if (quote) {
      if (char === quote) quote = null;
      else if (char === '\\' && quote === '"' && /["\\]/.test(script[i + 1] || '')) word += script[++i];
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= '';
    } else if (char === '\\' && i + 1 < script.length) {
      i++;
      if (script[i] !== '\n') word = (word ?? '') + script[i];
    } else if (char === '#' && word === null) {
      while (i + 1 < script.length && script[i + 1] !== '\n') i++;
    } else if (char === '&' && (/[<>]$/.test(word || '') || script[i + 1] === '>')) {
      word = (word ?? '') + char;
    } else if (/[;&|\n()]/.test(char)) {
      endCommand();
    } else if (/\s/.test(char)) {
      endWord();
    } else {
      word = (word ?? '') + char;
    }
  }
  endCommand();
  return result;
}

const PREFIXES = new Set(['sudo', 'time', 'exec', 'env', 'command', 'npx', 'corepack', 'then', 'do', 'if', 'else', '!', '{']);

const MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'yarnpkg', 'bun']);

// Drops "CI=1", "npx", "corepack" and wrappers such as "mise exec --" from the front of a command.
function stripPrefix(words) {
  const wrapped = words.indexOf('--');
  if (wrapped > 0 && !MANAGERS.has(words[0]) && /^(exec|run|x)$/.test(words[1])) return stripPrefix(words.slice(wrapped + 1));
  let i = 0;
  while (i < words.length && (PREFIXES.has(words[i]) || /^[A-Za-z_]\w*=/.test(words[i]) || (i > 0 && /^(-y|--yes)$/.test(words[i])))) i++;
  return words.slice(i);
}

const DIR_OPTIONS = new Set(['--prefix', '-C', '--dir', '--cwd']);
const VALUE_OPTIONS = new Set([
  '--loglevel', '--registry', '--cache', '--cache-folder', '--cache-dir', '--store-dir', '--omit', '--include', '--only', '--cpu', '--os', '--libc',
  '--network-timeout', '--network-concurrency', '--child-concurrency', '--mutex', '--reporter', '--maxsockets', '--fetch-timeout', '--fetch-retries',
  '--fetch-retry-mintimeout', '--fetch-retry-maxtimeout', '--modules-dir', '--virtual-store-dir', '--mode', '--linker', '--backend', '--install-strategy',
  '--userconfig', '--node-linker', '--use-yarnrc', '--modules-folder',
]);
const INSTALL_WORDS = {
  npm: new Set(['ci', 'clean-install', 'install-clean', 'install', 'i', 'in', 'ins', 'add']),
  pnpm: new Set(['install', 'i', 'ci']),
  yarn: new Set(['install']),
  bun: new Set(['install', 'i', 'ci']),
};

// Splits a package manager call into its folder, filters, flags and plain words.
function parseManagerCall(command) {
  const words = stripPrefix(command);
  const manager = /^(npm|pnpm|yarn|yarnpkg|bun)(?:@\S+)?$/.exec(words[0] || '')?.[1]?.replace('yarnpkg', 'yarn');
  if (!manager) return null;
  const call = { manager, dir: null, filters: [], flags: [], words: [] };
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (word === '--') break;
    if (/^\d*[<>]/.test(word) || word.startsWith('&>')) {
      if (/[<>]$/.test(word)) i++;
      continue;
    }
    if (!word.startsWith('-')) {
      call.words.push(word);
      continue;
    }
    const [, option, inline] = /^([^=]+)(?:=([\s\S]*))?$/.exec(word) || [null, word];
    const value = () => (inline !== undefined ? inline : words[++i]);
    const isFilter = manager === 'npm' ? option === '-w' || option === '--workspace' : option === '--filter' || option === '-F' || option === '--filter-prod';
    if (isFilter) {
      const filter = value();
      if (filter) call.filters.push(filter);
    } else if (DIR_OPTIONS.has(option)) {
      call.dir = value() ?? null;
    } else {
      if (VALUE_OPTIONS.has(option) && inline === undefined) i++;
      call.flags.push(inline === undefined ? option : `${option}=${inline}`);
    }
  }
  return call;
}

// Returns a description of the install, or undefined when the command is something else.
function parseInstall(command) {
  const call = parseManagerCall(command);
  if (!call) return undefined;
  const { manager, words, flags } = call;
  const has = (...names) => names.some((name) => flags.includes(name));
  if (has('-g', '--global', '--version', '-v', '--help', '-h')) return undefined;

  let { filters } = call;
  if (manager === 'yarn' && words[0] === 'workspaces' && words[1] === 'focus') {
    filters = words.slice(2);
  } else if (manager === 'yarn' && !words.length) {
    // Plain "yarn" installs.
  } else if (words.length !== 1 || !INSTALL_WORDS[manager].has(words[0])) {
    return undefined;
  }

  return {
    manager,
    dir: call.dir,
    filters,
    focus: words[1] === 'focus',
    production: command.slice(0, command.length - stripPrefix(command).length).includes('NODE_ENV=production') || has('--prod', '-P', '--production', '--omit=dev', '--only=production', '--production=true'),
    frozen: has('--immutable', '--frozen-lockfile', '--immutable=true', '--frozen-lockfile=true') || words[0] === 'ci',
    text: command.join(' '),
  };
}

module.exports = { commands, parseInstall, parseManagerCall, stripPrefix };
