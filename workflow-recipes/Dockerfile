# syntax=docker/dockerfile:1
FROM node:24.22.3-alpine AS builder

WORKDIR /app

# Shared prebuilt data-only package (no build step). Copied first because
# @clerum/workflow-runtime-core depends on it (file:../llm-providers) and
# workflow-recipes consumes it directly.
COPY packages/llm-providers ./packages/llm-providers
COPY packages/llm-provider-attempt-contract ./packages/llm-provider-attempt-contract
COPY packages/grok-provider-attempt-contract ./packages/grok-provider-attempt-contract
COPY packages/codex-catalog-projection ./packages/codex-catalog-projection
COPY packages/action-context-contracts ./packages/action-context-contracts
COPY packages/network-policy-core ./packages/network-policy-core
COPY packages/workflow-runtime-core/package.json packages/workflow-runtime-core/package-lock.json ./packages/workflow-runtime-core/
COPY packages/workflow-runtime-core/tsconfig.json ./packages/workflow-runtime-core/
COPY packages/workflow-runtime-core/src ./packages/workflow-runtime-core/src
WORKDIR /app/packages/workflow-runtime-core
RUN npm ci && npm run build

WORKDIR /app
COPY packages/workflow-recipe-capability-policy ./packages/workflow-recipe-capability-policy
COPY packages/image-policy ./packages/image-policy
COPY packages/desktop-app-links/package.json packages/desktop-app-links/index.cjs packages/desktop-app-links/index.d.ts ./packages/desktop-app-links/
COPY workflow-recipes/package.json workflow-recipes/package-lock.json ./workflow-recipes/
WORKDIR /app/workflow-recipes
RUN npm ci

COPY workflow-recipes/tsconfig.json workflow-recipes/tsconfig.build.json ./
COPY workflow-recipes/src ./src
RUN npm run build:docker

FROM node:24.22.3-alpine
ARG EVENFIRE_SOURCE_REVISION
ARG EVENFIRE_SERVICE_VERSION

WORKDIR /app

COPY packages/llm-providers ./packages/llm-providers
COPY packages/llm-provider-attempt-contract ./packages/llm-provider-attempt-contract
COPY packages/grok-provider-attempt-contract ./packages/grok-provider-attempt-contract
COPY packages/codex-catalog-projection ./packages/codex-catalog-projection
COPY packages/action-context-contracts ./packages/action-context-contracts
COPY packages/network-policy-core ./packages/network-policy-core
COPY packages/workflow-runtime-core/package.json packages/workflow-runtime-core/package-lock.json ./packages/workflow-runtime-core/
COPY --from=builder /app/packages/workflow-runtime-core/dist ./packages/workflow-runtime-core/dist
# injection/model.js requires @clerum/llm-providers from this package path.
# Node walks up from packages/workflow-runtime-core/, not from workflow-recipes/.
WORKDIR /app/packages/workflow-runtime-core
RUN npm ci --omit=dev
WORKDIR /app
COPY packages/workflow-recipe-capability-policy ./packages/workflow-recipe-capability-policy
COPY packages/image-policy ./packages/image-policy
COPY packages/desktop-app-links/package.json packages/desktop-app-links/index.cjs packages/desktop-app-links/index.d.ts ./packages/desktop-app-links/

COPY workflow-recipes/package.json workflow-recipes/package-lock.json ./workflow-recipes/
WORKDIR /app/workflow-recipes
ENV EVENFIRE_SOURCE_REVISION=$EVENFIRE_SOURCE_REVISION
ENV EVENFIRE_IMAGE_REVISION=$EVENFIRE_SOURCE_REVISION
ENV EVENFIRE_SERVICE_VERSION=$EVENFIRE_SERVICE_VERSION
RUN npm ci --omit=dev

COPY --from=builder /app/workflow-recipes/dist ./dist

USER node

# What this release can do, by name: see deploy/scripts/check-control-api-release-floor.sh.
LABEL ai.evenfire.capabilities="identity-canonical"
EXPOSE 8082

CMD ["node", "dist/main.js"]
