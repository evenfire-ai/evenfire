# MCP Host Dockerfile
#
# BUILD CONTEXT = repo root (not mcp-host/). mcp-host consumes the shared
# @clerum/llm-providers package via `file:../packages/llm-providers`, so the
# build must COPY packages/ alongside mcp-host/. Mirrors control-api /
# workflow-recipes. Build invocations pass `-f mcp-host/Dockerfile .`.
#
# Pinned to Node 24.22.3 by digest for the November 2026 Node.js security
# release. The HTTP regression covers the SDK and native fetch separately;
# the CI runtime image gate also checks the effective version and native modules.
FROM node:24.22.3-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS builder

WORKDIR /app

# better-sqlite3's install script downloads a prebuilt musl binary from GitHub
# and, when GitHub answers that download with an error, falls back to compiling
# with node-gyp. This toolchain makes that fallback work; it stays in this
# stage. It comes before the COPY lines below so that a change under packages/
# does not invalidate this layer.
RUN apk add --no-cache python3 make g++
# node-gyp also needs the Node headers, and downloads them from nodejs.org
# unless it is pointed at a directory that has them. The base image ships them
# under /usr/local/include/node, so the fallback compiles with no download.
# This is node-gyp's own setting; npm warns that it does not know
# npm_config_nodedir.
ENV npm_package_config_node_gyp_nodedir=/usr/local

# Shared prebuilt data-only package (no build step — ships index.cjs + .d.ts).
COPY packages/llm-providers ./packages/llm-providers
COPY packages/llm-provider-attempt-contract ./packages/llm-provider-attempt-contract
COPY packages/grok-provider-attempt-contract ./packages/grok-provider-attempt-contract
COPY packages/codex-catalog-projection ./packages/codex-catalog-projection
COPY packages/desktop-app-links ./packages/desktop-app-links
COPY packages/gfs-interaction-policy ./packages/gfs-interaction-policy
COPY packages/action-context-contracts ./packages/action-context-contracts
COPY packages/session-catalog-contract ./packages/session-catalog-contract

# Install dependencies (file: deps resolve to ../packages/llm-providers and
# ../packages/llm-provider-attempt-contract). This stage's node_modules ships
# in the image, so better-sqlite3's install script must run here.
COPY mcp-host/package*.json ./mcp-host/
WORKDIR /app/mcp-host
RUN npm ci

# Copy source code
COPY mcp-host/tsconfig.json mcp-host/tsconfig.build.json ./
COPY mcp-host/src ./src

# Build TypeScript, then drop devDependencies so the runtime stage does not
# run a second npm ci (better-sqlite3's prebuild timed out on that hop).
RUN npm run build && npm prune --omit=dev

# Production image
FROM node:24.22.3-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
ARG EVENFIRE_SOURCE_REVISION
ARG EVENFIRE_SERVICE_VERSION
ENV NODE_ENV=production

WORKDIR /app

# The chart and PDF renderers carry a face for Latin, Greek and Cyrillic; these
# fonts add the arrows, check marks, CJK, Arabic and Hebrew it lacks. Alpine
# packages Arabic and Hebrew apart from font-noto.
RUN apk add --no-cache font-dejavu font-noto font-noto-cjk font-noto-arabic font-noto-hebrew

# Copy the shared package + package files + the already-pruned install
COPY packages/llm-providers ./packages/llm-providers
COPY packages/llm-provider-attempt-contract ./packages/llm-provider-attempt-contract
COPY packages/grok-provider-attempt-contract ./packages/grok-provider-attempt-contract
COPY packages/codex-catalog-projection ./packages/codex-catalog-projection
COPY packages/desktop-app-links ./packages/desktop-app-links
COPY packages/gfs-interaction-policy ./packages/gfs-interaction-policy
COPY packages/action-context-contracts ./packages/action-context-contracts
COPY packages/session-catalog-contract ./packages/session-catalog-contract
COPY mcp-host/package*.json ./mcp-host/
WORKDIR /app/mcp-host
ENV EVENFIRE_SOURCE_REVISION=$EVENFIRE_SOURCE_REVISION
ENV EVENFIRE_IMAGE_REVISION=$EVENFIRE_SOURCE_REVISION
ENV EVENFIRE_SERVICE_VERSION=$EVENFIRE_SERVICE_VERSION
COPY --from=builder /app/mcp-host/node_modules ./node_modules
COPY --from=builder /app/mcp-host/dist ./dist

# Run as non-root user
RUN addgroup -g 1001 -S nodejs && \
    adduser -S nodejs -u 1001

# Create writable workspace for native tools (file_read, file_write, shell_exec)
RUN mkdir -p /workspace && chown nodejs:nodejs /workspace

USER nodejs

CMD ["node", "dist/main.js"]
