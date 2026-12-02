#!/usr/bin/env bash
# Contract for scripts/check-dockerfile-native-install.sh: it passes a builder
# that skips install scripts and a builder that ships node_modules with the
# toolchain and the Node headers setting, and names what a builder misses. It
# also fails a stage that copies a builder's node_modules and installs a
# toolchain, which would ship the compiler in the image.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CHECK="$REPO_ROOT/scripts/check-dockerfile-native-install.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
failures=0

fail() {
  echo "FAIL: $*" >&2
  failures=$((failures + 1))
}

passes() {
  local name="$1"
  shift
  if ! bash "$CHECK" "$@" >"$WORK/out" 2>&1; then
    fail "$name should pass: $(cat "$WORK/out")"
  fi
}

fails_naming() {
  local name="$1" expected="$2"
  shift 2
  if bash "$CHECK" "$@" >"$WORK/out" 2>&1; then
    fail "$name should fail"
  elif ! grep -q -- "$expected" "$WORK/out"; then
    fail "$name should name '$expected': $(cat "$WORK/out")"
  fi
}

cat >"$WORK/skips.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN npm ci --ignore-scripts
RUN npm run build
FROM node:24-slim
RUN npm ci --only=production
COPY --from=builder /app/dist ./dist
EOF
passes "a builder that skips install scripts and ships only dist/" "$WORK/skips.Dockerfile"

cat >"$WORK/ships.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
WORKDIR /app
RUN apk add --no-cache python3 make g++
ENV npm_package_config_node_gyp_nodedir=/usr/local
RUN npm ci
FROM node:24-alpine
COPY --from=builder /app/node_modules ./node_modules
EOF
passes "a builder that ships node_modules with the toolchain and headers" "$WORK/ships.Dockerfile"

cat >"$WORK/debian-inline.Dockerfile" <<'EOF'
FROM node:24 AS deps
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    # The compile fallback's toolchain.
    python3 build-essential
RUN npm_package_config_node_gyp_nodedir=/usr/local npm ci
FROM node:24-slim
COPY --from=deps /app/node_modules ./node_modules
EOF
passes "a Debian builder with build-essential and the setting on the npm ci line" "$WORK/debian-inline.Dockerfile"

cat >"$WORK/unnamed.Dockerfile" <<'EOF'
FROM node:24-alpine
RUN apk add --no-cache python3 make g++
ENV npm_package_config_node_gyp_nodedir=/usr/local
RUN npm ci
FROM node:24-alpine
COPY --from=0 /app/node_modules ./node_modules
EOF
passes "an unnamed builder copied by its index" "$WORK/unnamed.Dockerfile"

cat >"$WORK/scripts-unused.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN npm ci
RUN npm run build
FROM node:24-slim
COPY --from=builder /app/dist ./dist
EOF
fails_naming "a builder that runs install scripts it does not ship" "add --ignore-scripts" "$WORK/scripts-unused.Dockerfile"

cat >"$WORK/no-toolchain.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
ENV npm_package_config_node_gyp_nodedir=/usr/local
RUN npm ci
FROM node:24-alpine
COPY --from=builder /app/node_modules ./node_modules
EOF
fails_naming "a shipping builder without a toolchain" "installs no python3 make g++" "$WORK/no-toolchain.Dockerfile"

cat >"$WORK/toolchain-after.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
ENV npm_package_config_node_gyp_nodedir=/usr/local
RUN npm ci
RUN apk add --no-cache python3 make g++
FROM node:24-alpine
COPY --from=builder /app/node_modules ./node_modules
EOF
fails_naming "a toolchain installed after npm ci" "installs no python3 make g++" "$WORK/toolchain-after.Dockerfile"

cat >"$WORK/no-gpp.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN apk add --no-cache python3 make
ENV npm_package_config_node_gyp_nodedir=/usr/local
RUN npm ci
FROM node:24-alpine
COPY --from=builder /app/node_modules ./node_modules
EOF
fails_naming "a shipping builder without g++" "installs no g++" "$WORK/no-gpp.Dockerfile"

cat >"$WORK/no-headers.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN apk add --no-cache python3 make g++
RUN npm ci
FROM node:24-alpine
COPY --from=builder /app/node_modules ./node_modules
EOF
fails_naming "a shipping builder without the headers setting" "npm_package_config_node_gyp_nodedir" "$WORK/no-headers.Dockerfile"

cat >"$WORK/npm-nodedir.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN apk add --no-cache python3 make g++
ENV npm_config_nodedir=/usr/local
RUN npm ci
FROM node:24-alpine
COPY --from=builder /app/node_modules ./node_modules
EOF
fails_naming "npm's deprecated nodedir config instead of node-gyp's" "npm_package_config_node_gyp_nodedir" "$WORK/npm-nodedir.Dockerfile"

cat >"$WORK/ships-skipped.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN npm ci --ignore-scripts
FROM node:24-alpine
COPY --from=builder /app/node_modules ./node_modules
EOF
fails_naming "a builder that ships node_modules built without install scripts" "native modules are never built" "$WORK/ships-skipped.Dockerfile"

cat >"$WORK/ignore-false.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN npm ci --ignore-scripts=false
RUN npm run build
FROM node:24-slim
COPY --from=builder /app/dist ./dist
EOF
fails_naming "a builder that sets --ignore-scripts=false" "add --ignore-scripts" "$WORK/ignore-false.Dockerfile"

# npm 11 turns --ignore-scripts off only for `false` and --no-ignore-scripts;
# any other value, and a flag the shell unquotes, skips install scripts.
cat >"$WORK/ships-ignore-one.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN apk add --no-cache python3 make g++
ENV npm_package_config_node_gyp_nodedir=/usr/local
RUN npm ci --ignore-scripts=1
FROM node:24-alpine
COPY --from=builder /app/node_modules ./node_modules
EOF
fails_naming "a shipping builder that sets --ignore-scripts=1" "native modules are never built" "$WORK/ships-ignore-one.Dockerfile"

cat >"$WORK/ships-ignore-quoted.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN apk add --no-cache python3 make g++
ENV npm_package_config_node_gyp_nodedir=/usr/local
RUN npm ci "--ignore-scripts"
FROM node:24-alpine
COPY --from=builder /app/node_modules ./node_modules
EOF
fails_naming "a shipping builder with a quoted --ignore-scripts" "native modules are never built" "$WORK/ships-ignore-quoted.Dockerfile"

cat >"$WORK/skips-ignore-one.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN npm ci --ignore-scripts=1
RUN npm run build
FROM node:24-slim
COPY --from=builder /app/dist ./dist
EOF
passes "a builder that skips install scripts with --ignore-scripts=1" "$WORK/skips-ignore-one.Dockerfile"

cat >"$WORK/ignore-quoted-false.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN npm ci "--ignore-scripts=false"
RUN npm run build
FROM node:24-slim
COPY --from=builder /app/dist ./dist
EOF
fails_naming "a builder that sets a quoted --ignore-scripts=false" "add --ignore-scripts" "$WORK/ignore-quoted-false.Dockerfile"

cat >"$WORK/no-ignore.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN npm ci --no-ignore-scripts
RUN npm run build
FROM node:24-slim
COPY --from=builder /app/dist ./dist
EOF
fails_naming "a builder that sets --no-ignore-scripts" "add --ignore-scripts" "$WORK/no-ignore.Dockerfile"

cat >"$WORK/skips-ignore-zero.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN npm ci --ignore-scripts=0
RUN npm run build
FROM node:24-slim
COPY --from=builder /app/dist ./dist
EOF
passes "a builder that sets --ignore-scripts=0, which npm reads as on" "$WORK/skips-ignore-zero.Dockerfile"

cat >"$WORK/ignore-longer.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN npm ci --ignore-scripts-x
RUN npm run build
FROM node:24-slim
COPY --from=builder /app/dist ./dist
EOF
fails_naming "a builder that passes a longer option than --ignore-scripts" "add --ignore-scripts" "$WORK/ignore-longer.Dockerfile"

cat >"$WORK/ignore-variable.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN npm ci --ignore-scripts=${IGNORE_SCRIPTS}
RUN npm run build
FROM node:24-slim
COPY --from=builder /app/dist ./dist
EOF
fails_naming "a builder that sets --ignore-scripts from a variable" "from a variable" "$WORK/ignore-variable.Dockerfile"

cat >"$WORK/ships-ignore-variable.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN apk add --no-cache python3 make g++
ENV npm_package_config_node_gyp_nodedir=/usr/local
RUN npm ci --ignore-scripts "$IGNORE_SCRIPTS"
FROM node:24-alpine
COPY --from=builder /app/node_modules ./node_modules
EOF
fails_naming "a shipping builder that sets --ignore-scripts from a variable" "from a variable" "$WORK/ships-ignore-variable.Dockerfile"

cat >"$WORK/no-builder.Dockerfile" <<'EOF'
FROM node:24-slim
RUN npm ci --omit=dev
EOF
fails_naming "a Dockerfile with no builder stage that runs npm ci" "checked no builder stage" "$WORK/no-builder.Dockerfile"

cat >"$WORK/empty-headers.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN apk add --no-cache python3 make g++
ENV npm_package_config_node_gyp_nodedir=
RUN npm ci
FROM node:24-alpine
COPY --from=builder /app/node_modules ./node_modules
EOF
fails_naming "an empty headers setting" "npm_package_config_node_gyp_nodedir" "$WORK/empty-headers.Dockerfile"

cat >"$WORK/empty-quoted-headers.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN apk add --no-cache python3 make g++
ENV npm_package_config_node_gyp_nodedir=""
RUN npm ci
FROM node:24-alpine
COPY --from=builder /app/node_modules ./node_modules
EOF
fails_naming "an empty quoted headers setting" "npm_package_config_node_gyp_nodedir" "$WORK/empty-quoted-headers.Dockerfile"

# A non-empty value counts whether it is quoted or not, in each form.
cat >"$WORK/quoted-headers.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN apk add --no-cache python3 make g++
ENV npm_package_config_node_gyp_nodedir="/usr/local"
RUN npm ci
FROM node:24-alpine
COPY --from=builder /app/node_modules ./node_modules
EOF
passes "a quoted headers setting" "$WORK/quoted-headers.Dockerfile"

cat >"$WORK/space-headers.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN apk add --no-cache python3 make g++
ENV npm_package_config_node_gyp_nodedir /usr/local
RUN npm ci
FROM node:24-alpine
COPY --from=builder /app/node_modules ./node_modules
EOF
passes "a headers setting in ENV's space form" "$WORK/space-headers.Dockerfile"

cat >"$WORK/inline-quoted-headers.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN apk add --no-cache python3 make g++
RUN npm_package_config_node_gyp_nodedir='/usr/local' npm ci
FROM node:24-alpine
COPY --from=builder /app/node_modules ./node_modules
EOF
passes "a single-quoted headers setting on the npm ci line" "$WORK/inline-quoted-headers.Dockerfile"

cat >"$WORK/headers-after.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN apk add --no-cache python3 make g++
RUN npm ci
ENV npm_package_config_node_gyp_nodedir=/usr/local
FROM node:24-alpine
COPY --from=builder /app/node_modules ./node_modules
EOF
fails_naming "a headers setting after npm ci" "npm_package_config_node_gyp_nodedir" "$WORK/headers-after.Dockerfile"

cat >"$WORK/no-python.Dockerfile" <<'EOF'
FROM node:24 AS deps
RUN apt-get update && apt-get install -y --no-install-recommends build-essential
ENV npm_package_config_node_gyp_nodedir=/usr/local
RUN npm ci
FROM node:24-slim
COPY --from=deps /app/node_modules ./node_modules
EOF
fails_naming "build-essential without python3" "installs no python3 before" "$WORK/no-python.Dockerfile"

cat >"$WORK/runtime-toolchain.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN apk add --no-cache python3 make g++
ENV npm_package_config_node_gyp_nodedir=/usr/local
RUN npm ci
FROM node:24-alpine
RUN apk add --no-cache font-dejavu g++
COPY --from=builder /app/node_modules ./node_modules
EOF
fails_naming "a stage that copies a builder's node_modules and installs a compiler" "installs g++" "$WORK/runtime-toolchain.Dockerfile"

cat >"$WORK/runtime-own-toolchain.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN npm ci --ignore-scripts
RUN npm run build
FROM node:24
RUN apt-get update && apt-get install -y --no-install-recommends build-essential python3
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
EOF
passes "a final stage with its own toolchain that copies only dist/ from the builder" "$WORK/runtime-own-toolchain.Dockerfile"

cat >"$WORK/runtime-build-base.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN apk add --no-cache python3 make g++
ENV npm_package_config_node_gyp_nodedir=/usr/local
RUN npm ci
FROM node:24-alpine
RUN apk add --no-cache build-base font-dejavu
COPY --from=builder /app/node_modules ./node_modules
EOF
fails_naming "a stage that copies a builder's node_modules and installs build-base" "installs build-base" "$WORK/runtime-build-base.Dockerfile"

cat >"$WORK/runtime-every-tool.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN apk add --no-cache python3 make g++
ENV npm_package_config_node_gyp_nodedir=/usr/local
RUN npm ci
FROM node:24-alpine
RUN apk add --no-cache python3 make g++ gcc build-base
RUN apt-get install -y build-essential
COPY --from=builder /app/node_modules ./node_modules
EOF
fails_naming "a stage that copies a builder's node_modules and installs every toolchain package" "installs python3 make g++ gcc build-base build-essential" "$WORK/runtime-every-tool.Dockerfile"

cat >"$WORK/ships-build-base.Dockerfile" <<'EOF'
FROM node:24-alpine AS builder
RUN apk add --no-cache python3 build-base
ENV npm_package_config_node_gyp_nodedir=/usr/local
RUN npm ci
FROM node:24-alpine
COPY --from=builder /app/node_modules ./node_modules
EOF
passes "a shipping Alpine builder with python3 and build-base" "$WORK/ships-build-base.Dockerfile"

passes "the repository's mcp-host images"

if [ "$failures" -ne 0 ]; then
  echo "FAIL: $failures check-dockerfile-native-install case(s)." >&2
  exit 1
fi
echo "PASS: check-dockerfile-native-install passes both builder kinds, names what a builder misses, and fails a stage that copies node_modules and installs a toolchain."
