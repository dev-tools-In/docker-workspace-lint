#!/usr/bin/env bash
# Builds and runs real images: broken before --fix, working after it. Needs Docker.
set -euo pipefail
tool="$(cd "$(dirname "$0")/.." && pwd)/bin/docker-workspace-lint.js"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

check() {
  local name=$1
  cd "$work/$name"
  if node "$tool"; then echo "$name: expected a finding"; exit 1; fi
  if docker build -q -t "dwl-$name" . && docker run --rm "dwl-$name"; then
    echo "$name: the image works without the fix, so the finding is wrong"; exit 1
  fi
  node "$tool" --fix
  docker build -q -t "dwl-$name" .
  test "$(docker run --rm "dwl-$name")" = "2 seconds"
  echo "$name: ok"
}

workspace() {
  mkdir -p "$work/$1/apps/web" "$work/$1/packages/ui"
  cd "$work/$1"
  echo '{"name":"root","private":true,"workspaces":["apps/*","packages/*"]}' > package.json
  echo "{\"name\":\"web\",\"version\":\"1.0.0\",\"dependencies\":{\"ui\":\"$2\"}}" > apps/web/package.json
  echo 'console.log(require("ui"))' > apps/web/index.js
  echo '{"name":"ui","version":"1.0.0","main":"index.js","dependencies":{"ms":"2.1.3"}}' > packages/ui/package.json
  echo 'module.exports = require("ms")(2000, { long: true })' > packages/ui/index.js
  echo node_modules > .dockerignore
}

# pnpm: the frozen install passes, then the program cannot find "ms".
workspace pnpm 'workspace:*'
printf 'packages:\n  - apps/*\n  - packages/*\n' > pnpm-workspace.yaml
npx -y pnpm@10 install --lockfile-only
cat > Dockerfile <<'D'
FROM node:24-alpine
RUN npm install --global pnpm@10
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile
COPY . .
CMD ["node", "apps/web/index.js"]
D
check pnpm

# npm: "ui" is used directly, but nothing that was copied depends on it.
workspace npm '1.0.0'
echo '{"name":"web","version":"1.0.0"}' > apps/web/package.json
npm install --package-lock-only --no-audit --no-fund
cat > Dockerfile <<'D'
FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
RUN npm ci
COPY . .
WORKDIR /app/packages/ui
CMD ["node", "-p", "require('./index.js')"]
D
check npm

# Yarn 1: the install itself fails.
workspace yarn '1.0.0'
npx -y yarn@1.22.22 install --ignore-scripts
cat > Dockerfile <<'D'
FROM node:24-alpine
WORKDIR /app
COPY package.json yarn.lock ./
COPY apps/web/package.json apps/web/
RUN yarn install --frozen-lockfile
COPY . .
CMD ["node", "apps/web/index.js"]
D
check yarn
