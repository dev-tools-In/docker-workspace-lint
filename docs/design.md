# Design

## Problem

A monorepo Dockerfile often copies each workspace `package.json` by hand before the install step, so Docker can cache the install layer. When a workspace is added and its `COPY` line is not, the image breaks. Depending on the package manager, the install fails, or it passes and the image breaks later with `Cannot find module`.

## What each package manager does

Measured with a workspace `a` that depends on `b`, and an unrelated workspace `c`. One manifest was removed, the install was run, then the sources were restored and the code was run.

| Manifest missing at install | npm 8, 9, 10, 11 | pnpm 10 | Yarn 1.22 | Yarn 3 and 4 | Bun 1 |
| --- | --- | --- | --- | --- | --- |
| `b`, a dependency of a copied workspace | works | frozen install passes, then `Cannot find module`; non-frozen install fails | install fails | install fails | install fails |
| `c`, not a dependency of anything copied | `Cannot find module` if `c` is used | same | same | `--immutable` fails; otherwise same as npm | see below |

Bun 1.3.14 and older reject `--frozen-lockfile` when any workspace is missing. Bun 1.4.0 and newer accept it. Without `--frozen-lockfile`, every version fails when a workspace listed by its exact path (not by a glob) is missing. Filters do not change this.

## Rules

A missing manifest is reported when one of these holds:

1. A workspace whose manifest is present depends on it (all managers except npm). For a frozen pnpm install, which passes either way, dev dependencies and dependencies of the root package count only when the folder later reaches the image. Repositories such as n8n leave dev-only workspaces out on purpose.
2. The install is filtered to it, for example `--filter web` or `-w web`.
3. The image uses the workspace after the install (its folder is entered or named in a command), it has dependencies of its own, and the install did not see its manifest.
4. The install is Yarn 2 or newer with `--immutable`, or Bun before 1.4 with `--frozen-lockfile`.
5. The install is Bun without `--frozen-lockfile`, and `package.json` lists the workspace by its exact path.
6. `--strict` is on: every workspace manifest must be present.

When the answer depends on something the tool cannot read, such as a build argument without a default, `turbo prune` output or a `git clone`, it prints a note and does not report a problem. A workspace whose folder is copied but never named in a command also gets a note, because a task runner may install it.

## Approach

The tool reads files only. It never runs Docker or a package manager, and it has no dependencies.

It simulates where each manifest lands in the image, stage by stage: `COPY`, `ADD`, `WORKDIR`, `FROM`, `COPY --from`, bind mounts, build arguments and `.dockerignore`. At each install it compares the manifests in the image with the ones the rules need.

Considered and rejected:

- **Matching text** (is `packages/ui/package.json` mentioned in the Dockerfile?). Simple, but wrong for globs, multi-stage builds and filtered installs.
- **Running `docker build`.** Exact, but slow, needs Docker, and pnpm's silent case still passes.

## Modules

- `lib/glob.js`: glob and `.dockerignore` matching.
- `lib/workspaces.js`: workspaces, dependency edges and package manager.
- `lib/dockerfile.js`: Dockerfile instructions and variables.
- `lib/shell.js`: commands inside `RUN`, and what counts as an install.
- `lib/image.js`: where manifests land in each stage.
- `lib/lint.js`: applies the rules.
- `lib/fix.js`: inserts the missing `COPY` lines.
