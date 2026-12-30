# docker-workspace-lint

Find workspace `package.json` files your Dockerfile forgets to `COPY` before install.

[![npm version](https://img.shields.io/npm/v/docker-workspace-lint.svg)](https://www.npmjs.com/package/docker-workspace-lint)
[![npm downloads](https://img.shields.io/npm/dm/docker-workspace-lint.svg)](https://www.npmjs.com/package/docker-workspace-lint)
[![CI](https://github.com/dev-tools-In/docker-workspace-lint/actions/workflows/ci.yml/badge.svg)](https://github.com/dev-tools-In/docker-workspace-lint/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[Website with a live demo](https://docker-workspace-lint.vijaymisal.tech) · [Source on GitHub](https://github.com/dev-tools-In/docker-workspace-lint) · [Report an issue](https://github.com/dev-tools-In/docker-workspace-lint/issues)

Monorepo Dockerfiles often copy each `package.json` by hand so Docker can cache the install layer. Then someone adds a workspace, forgets the `COPY` line, and the image breaks. **docker-workspace-lint** finds the missing lines without running Docker, and can add them.

```sh
npx docker-workspace-lint
```

```text
apps/web/Dockerfile:9  pnpm install --frozen-lockfile
  1 workspace manifest missing before this install:
    @acme/ui  @acme/web depends on it
  Add before line 9:
    COPY packages/ui/package.json packages/ui/

Checked 1 workspace install in 1 Dockerfile. Found 1 missing manifest.
```

```sh
npx docker-workspace-lint --fix
```

Works with npm, pnpm, Yarn and Bun workspaces. No runtime dependencies.

## Why the build does not always tell you

With pnpm, the install can pass and the image fails later:

```text
RUN pnpm install --frozen-lockfile    # exit code 0
CMD ["node", "apps/web/index.js"]     # Error: Cannot find module 'ms'
```

Each package manager reacts differently, so the rules differ too. These results come from running the real tools:

| Missing manifest | npm 8 to 11 | pnpm 10 | Yarn 1 | Yarn 3 and 4 | Bun |
| --- | --- | --- | --- | --- | --- |
| A dependency of a copied workspace | works | frozen install passes, fails at run time | install fails | install fails | install fails |
| Any other workspace | fails if used | fails if used | fails if used | `--immutable` fails | frozen install fails before Bun 1.4 |

## What it understands

- `COPY` and `ADD` with globs, quoted paths, `--parents`, `--exclude` and `--from`
- Multi-stage builds, `WORKDIR`, `ARG` and `ENV`, bind mounts and `.dockerignore`
- Installs inside `sh -c "..."` and heredocs
- Filtered installs such as `pnpm install --filter web...` and `npm ci -w web`
- A workspace that is used after the install, for example `npm run build -w api`, but was not installed

When it cannot know the answer, it prints a note and does not fail. Examples are `turbo prune` output and a build argument without a value.

## Use it in CI

```yaml
- run: npx docker-workspace-lint
```

| Exit code | Meaning |
| --- | --- |
| `0` | No missing manifests |
| `1` | One or more missing manifests |
| `2` | It could not run: bad option, no workspaces or no Dockerfile |

## Options

| Option | What it does |
| --- | --- |
| `[Dockerfile ...]` | Check only these files. By default it checks every `Dockerfile`, `Dockerfile.*`, `*.Dockerfile` and `Containerfile`. |
| `--fix` | Add the missing `COPY` lines |
| `--strict` | Require every workspace manifest before each install |
| `--ignore <name>` | Skip a workspace, by name or folder. Repeatable. |
| `--build-arg <NAME=value>` | Set a build argument. Repeatable. |
| `--root <folder>` | Workspace root. Default: the current folder. |
| `--context <folder>` | Docker build context. By default it is worked out for each Dockerfile. |
| `--json` | Print the report as JSON |

## JavaScript and TypeScript

```js
import { lint, fix } from 'docker-workspace-lint';

const report = lint({ root: '.', ignore: ['e2e'] });

console.log(report.findings[0].missing[0].name); // '@acme/ui'
console.log(report.findings[0].fix.lines);       // ['COPY packages/ui/package.json packages/ui/']

fix({ root: '.' }); // writes the Dockerfiles
```

CommonJS works with `require('docker-workspace-lint')`. TypeScript declarations are included.

## Do you need it?

If you can use `COPY --parents packages/*/package.json ./`, new workspaces are picked up without an edit, and you may not need this tool. It helps when you list files by hand, when images should contain only some workspaces, or when `.dockerignore` might hide one.

## Limits

It reads files and does not run your build, so it does not see files created by scripts. It does not check tools other than npm, pnpm, Yarn and Bun. The rules and the measurements behind them are in [docs/design.md](https://github.com/dev-tools-In/docker-workspace-lint/blob/main/docs/design.md).

Requires Node.js 20 or newer.

## License

MIT

## Support

[Sponsor this project on GitHub](https://github.com/sponsors/vjymisal0) or [buy me a coffee](https://buymeacoffee.com/vjymisal0).
