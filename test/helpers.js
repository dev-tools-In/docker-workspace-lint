const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Write a project to a temporary folder. Object values are saved as JSON.
function project(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dwl-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}

const lines = (...text) => text.join('\n') + '\n';

module.exports = { project, lines };
