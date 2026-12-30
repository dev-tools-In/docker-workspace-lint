'use strict';

// Like Docker, only at the start of a word, so "<<<text" and "$((1<<N))" are not heredocs.
const HEREDOC = /(?<!\S)\d*<<(-?)\s*(["']?)([^\s<"']+)\2/g;

function jsonArray(text) {
  if (!text.startsWith('[')) return null;
  try {
    const list = JSON.parse(text);
    return Array.isArray(list) && list.every((item) => typeof item === 'string') ? list : null;
  } catch {
    return null;
  }
}

// Returns [{ name, value, flags, args, json, heredoc, line, endLine }] with 1-based lines.
function parseDockerfile(text) {
  const source = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  let escape = '\\';
  for (const line of source) {
    const directive = /^\s*#\s*([\w-]+)\s*=\s*(.+?)\s*$/.exec(line);
    if (!directive) break;
    if (directive[1].toLowerCase() === 'escape' && directive[2] === '`') escape = '`';
  }

  const instructions = [];
  const isComment = (line) => /^\s*#/.test(line);
  for (let i = 0; i < source.length; i++) {
    if (!source[i].trim() || isComment(source[i])) continue;
    const start = i;
    let joined = '';
    for (;;) {
      const line = source[i];
      const continued = line.trimEnd().endsWith(escape);
      joined += continued ? line.trimEnd().slice(0, -1) + ' ' : line;
      if (!continued) break;
      do i++; while (i < source.length && (!source[i].trim() || isComment(source[i])));
      if (i >= source.length) break;
    }

    const match = /^\s*([A-Za-z]+)(?:\s+([\s\S]*))?$/.exec(joined);
    if (!match) continue;
    const name = match[1].toUpperCase();
    let rest = (match[2] || '').trim();

    let heredoc = null;
    if (name === 'RUN' || name === 'COPY' || name === 'ADD') {
      for (const [, dash, , word] of rest.matchAll(HEREDOC)) {
        const text = (line) => (dash ? line.replace(/^\t+/, '') : line);
        const end = source.findIndex((line, at) => at > i && text(line) === word);
        if (end < 0) continue; // Docker refuses a heredoc without an end, so this is something else.
        const body = source.slice(i + 1, end).map(text);
        i = end;
        heredoc = (heredoc === null ? '' : heredoc + '\n') + body.join('\n');
      }
    }

    const flags = [];
    if (['RUN', 'COPY', 'ADD', 'FROM', 'HEALTHCHECK'].includes(name)) {
      let flag;
      while ((flag = /^--[a-z][\w-]*(?:=(?:"[^"]*"|\S)*)?(?=\s|$)/.exec(rest))) {
        flags.push(flag[0]);
        rest = rest.slice(flag[0].length).trim();
      }
    }
    const json = jsonArray(rest);
    instructions.push({
      name,
      value: rest,
      flags,
      args: json || rest.split(/\s+/).filter(Boolean),
      json,
      heredoc,
      line: start + 1,
      endLine: Math.min(i, source.length - 1) + 1,
    });
  }
  return instructions;
}

// Expands $NAME, ${NAME}, ${NAME:-default} and ${NAME:+other}. Any other ${...} counts as unknown.
function expand(text, vars) {
  let unknown = false;
  const inner = (word) => {
    const result = expand(word, vars);
    unknown ||= result.unknown;
    return result.text;
  };
  const expanded = text.replace(/\\\$|\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(?:(:?[-+])((?:[^{}]|\$\{[^{}]*\})*))?\}|\{[^}]*\})/g, (all, bare, braced, operator, word) => {
    if (all === '\\$') return '$';
    const value = vars.get(bare || braced);
    if (operator?.endsWith('-')) return value || inner(word);
    if (operator?.endsWith('+')) return value ? inner(word) : '';
    if (value === undefined) {
      unknown = true;
      return all;
    }
    return value;
  });
  return { text: expanded, unknown };
}

// Reads one COPY argument: Docker removes quotes, and expands variables outside single quotes.
function expandPath(text, vars) {
  const literal = /^'([^']*)'$/.exec(text);
  return literal ? { text: literal[1], unknown: false } : expand(unquote(text), vars);
}

const unquote = (text) => text.replace(/["']/g, '');

module.exports = { parseDockerfile, expand, expandPath, unquote };
