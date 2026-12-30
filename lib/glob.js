'use strict';

const cache = new Map();

// "*" and "?" stay inside a path segment, "**" crosses segments.
// Docker does not expand braces, so its patterns pass "docker".
function globToRegExp(pattern, docker = false) {
  const key = (docker ? 'd' : 'w') + pattern;
  if (cache.has(key)) return cache.get(key);
  const glob = pattern.replace(/(\*\*\/)+/g, '**/');
  let out = '';
  let braces = 0;
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') {
        i++;
        out += '(?:[^/]+/)*';
      } else {
        out += '.*';
      }
    } else if (char === '*') {
      out += '[^/]*';
    } else if (char === '?') {
      out += '[^/]';
    } else if (char === '[' && glob.indexOf(']', i + 2) > 0) {
      const end = glob.indexOf(']', i + 2);
      out += '[' + glob.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']';
      i = end;
    } else if (char === '{' && !docker && glob.indexOf('}', i) > 0) {
      braces++;
      out += '(?:';
    } else if (char === '}' && braces) {
      braces--;
      out += ')';
    } else if (char === ',' && braces) {
      out += '|';
    } else {
      out += char.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
    }
  }
  let regexp;
  try {
    regexp = new RegExp('^' + out + '$');
  } catch {
    regexp = /(?!)/; // A pattern such as "[user-id]" is not a valid range, and matches nothing.
  }
  cache.set(key, regexp);
  return regexp;
}

const isGlob = (text) => /[*?[{]/.test(text);
const isDockerGlob = (text) => /[*?[]/.test(text);

// Returns a function that says whether .dockerignore excludes a path.
// A pattern also covers everything below a folder it matches. The last match wins.
function ignoreMatcher(text) {
  const rules = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const negated = line.startsWith('!');
      const pattern = (negated ? line.slice(1).trim() : line).replace(/^(\.?\/)+/, '').replace(/\/+$/, '');
      return { negated, pattern };
    })
    .filter((rule) => rule.pattern);

  return (file) => {
    const segments = file.split('/');
    const prefixes = segments.map((_, i) => segments.slice(0, i + 1).join('/'));
    let ignored = false;
    for (const { negated, pattern } of rules) {
      if (ignored !== negated) continue;
      if (pattern === '.' || prefixes.some((prefix) => globToRegExp(pattern, true).test(prefix))) ignored = !negated;
    }
    return ignored;
  };
}

module.exports = { globToRegExp, ignoreMatcher, isGlob, isDockerGlob };
