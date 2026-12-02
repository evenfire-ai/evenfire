FROM node:24.22.3-alpine AS builder
WORKDIR /app

ARG CONTROL_API_INTERNAL_URL=http://control-api.control-plane.svc.cluster.local:8090
ARG NEXT_PUBLIC_CLERUM_ENABLE_LOCAL_TEMPLATES=false
ENV CONTROL_API_INTERNAL_URL=${CONTROL_API_INTERNAL_URL}
ENV NEXT_PUBLIC_CLERUM_ENABLE_LOCAL_TEMPLATES=${NEXT_PUBLIC_CLERUM_ENABLE_LOCAL_TEMPLATES}

COPY packages/workflow-recipe-capability-policy ./packages/workflow-recipe-capability-policy
COPY packages/display-field ./packages/display-field
COPY packages/frontend-components ./packages/frontend-components
COPY packages/gfs-interaction-policy ./packages/gfs-interaction-policy
COPY packages/llm-providers ./packages/llm-providers
COPY control-ui/package*.json ./control-ui/
WORKDIR /app/control-ui
# Next's bundler does not follow file: symlinks reliably, so materialize the
# shared @clerum/* packages as real copies inside node_modules (same pattern as
# workflow-recipe-capability-policy above).
RUN npm ci \
  && rm -rf node_modules/@clerum/workflow-recipe-capability-policy \
  && mkdir -p node_modules/@clerum \
  && cp -R ../packages/workflow-recipe-capability-policy node_modules/@clerum/workflow-recipe-capability-policy \
  && rm -rf node_modules/@clerum/llm-providers \
  && cp -R ../packages/llm-providers node_modules/@clerum/llm-providers \
  && rm -rf node_modules/@clerum/display-field \
  && cp -R ../packages/display-field node_modules/@clerum/display-field \
  && rm -rf node_modules/@clerum/frontend-components \
  && cp -R ../packages/frontend-components node_modules/@clerum/frontend-components \
  && rm -rf node_modules/@clerum/gfs-interaction-policy \
  && cp -R ../packages/gfs-interaction-policy node_modules/@clerum/gfs-interaction-policy

# Next type-checks the Playwright config, which imports this shared loader.
COPY scripts/qa-recorder /app/scripts/qa-recorder
COPY control-ui ./
RUN npm run build

FROM node:24.22.3-alpine
# Alpine's minimum fixes for CVE-2026-124709 (OpenSSL) and CVE-2026-140044 (BusyBox).
# Remove each upgrade once the runtime base ships those packages at these versions or newer.
RUN apk add --no-cache 'libcrypto3>=3.5.9-r2' 'libssl3>=3.5.9-r2' \
  'busybox>=1.37.0-r32' 'busybox-binsh>=1.37.0-r32' 'ssl_client>=1.37.0-r32'
# The app starts with node (CMD below), so the runtime image drops the npm CLI
# the base image bundles, together with npm's own dependencies (tar, undici, ...).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
RUN addgroup -S app && adduser -S app -G app
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000

COPY --from=builder --chown=app:app /app/packages ./packages
COPY --from=builder --chown=app:app /app/control-ui/package*.json ./control-ui/
COPY --from=builder --chown=app:app /app/control-ui/.next ./control-ui/.next
COPY --from=builder --chown=app:app /app/control-ui/public ./control-ui/public
COPY --from=builder --chown=app:app /app/control-ui/node_modules ./control-ui/node_modules
COPY --from=builder --chown=app:app /app/control-ui/next.config.js ./control-ui/next.config.js

EXPOSE 3000
USER app
WORKDIR /app/control-ui

# `next start -p 3000`, the package's start script, run without npm.
CMD ["node", "node_modules/next/dist/bin/next", "start", "-p", "3000"]
