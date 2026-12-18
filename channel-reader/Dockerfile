# BUILD CONTEXT = repo root. channel-reader depends on
# @clerum/reply-text-guard via file:../packages/reply-text-guard.
# Build with: docker build -f channel-reader/Dockerfile .
FROM node:24.22.3-alpine AS builder

WORKDIR /app

COPY packages/reply-text-guard/package.json packages/reply-text-guard/index.cjs packages/reply-text-guard/index.d.ts ./packages/reply-text-guard/
COPY channel-reader/package.json channel-reader/package-lock.json* ./channel-reader/
WORKDIR /app/channel-reader
RUN npm ci

COPY channel-reader/tsconfig.json ./
COPY channel-reader/src ./src
RUN npm run build

FROM node:24.22.3-alpine

WORKDIR /app

COPY packages/reply-text-guard/package.json packages/reply-text-guard/index.cjs packages/reply-text-guard/index.d.ts ./packages/reply-text-guard/
COPY channel-reader/package.json channel-reader/package-lock.json* ./channel-reader/
WORKDIR /app/channel-reader
RUN npm ci --omit=dev

COPY --from=builder /app/channel-reader/dist ./dist

USER node

CMD ["node", "dist/main.js"]
