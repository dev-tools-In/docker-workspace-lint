# Changelog

## 0.2.0

This version finds more. A build that passed with 0.1.0 can now fail, because some installs were skipped without a word.

- An install inside `sh -c "..."` or `bash -lc '...'` is now checked.
- Quoted paths such as `COPY "apps/web/package.json" "apps/web/"` are now read the way Docker reads them. Before, the install after them was not checked.
- Text such as `<<<word` or `$((1<<N))` no longer hides the rest of the Dockerfile, and heredoc names such as `END-OF` work.
- Braces in `COPY` and `.dockerignore` are plain characters, as in Docker. Before, `COPY packages/{ui,db}/package.json` counted as a copy, although Docker cannot find such a file.
- A bracket path such as `COPY app/[user-id] ./` no longer stops the check with `Invalid regular expression`.
- `${A:-${B}}` is now read correctly. A form this tool does not know, such as `${A%/}`, gives a note and not a finding.
- `NODE_ENV=production pnpm install` skips `devDependencies`, as `ENV NODE_ENV=production` already did.
- `--fix` adds a line once when the same Dockerfile is named twice, and no longer changes other lines when a file mixes line endings.
- A `package.json` that is not an object, a `workspaces` list with other values, or an `ignore` or `files` option that is not an array now gives a clear message.
- Very long Dockerfiles and repeated `**/` patterns no longer take many seconds.

## 0.1.0

- Initial release: find workspace `package.json` files that a Dockerfile does not copy before `npm`, `pnpm`, `yarn` or `bun` install, with `--fix`, a JSON report and a JavaScript API.
