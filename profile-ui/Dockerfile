FROM node:24.22.3-alpine AS builder
WORKDIR /app

COPY packages/desktop-app-links ./packages/desktop-app-links
COPY packages/frontend-components ./packages/frontend-components
COPY profile-ui/package*.json ./profile-ui/
WORKDIR /app/profile-ui
# Next's bundler does not follow file: symlinks reliably, so materialize the
# shared package as a real copy inside node_modules.
RUN npm ci \
  && rm -rf node_modules/@clerum/desktop-app-links \
  && mkdir -p node_modules/@clerum \
  && cp -R ../packages/desktop-app-links node_modules/@clerum/desktop-app-links \
  && rm -rf node_modules/@clerum/frontend-components \
  && cp -R ../packages/frontend-components node_modules/@clerum/frontend-components

COPY profile-ui ./
ARG PROFILE_DESKTOP_HANDOFF_ENABLED=false
ENV NEXT_PUBLIC_PROFILE_DESKTOP_HANDOFF_ENABLED=${PROFILE_DESKTOP_HANDOFF_ENABLED}
RUN npm run build \
  && npm prune --omit=dev --ignore-scripts

FROM node:24.22.3-alpine
# Alpine's minimum fixes for CVE-2026-124709 (OpenSSL) and CVE-2026-140044 (BusyBox).
# Remove each upgrade once the runtime base ships those packages at these versions or newer.
RUN apk add --no-cache 'libcrypto3>=3.5.9-r2' 'libssl3>=3.5.9-r2' \
  'busybox>=1.37.0-r32' 'busybox-binsh>=1.37.0-r32' 'ssl_client>=1.37.0-r32'
# The app starts with node (CMD below), so the runtime image drops the npm CLI
# the base image bundles, together with npm's own dependencies (tar, undici, ...).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
RUN addgroup -S app && adduser -S app -G app
WORKDIR /app/profile-ui

ENV NODE_ENV=production
ENV PORT=3001

COPY --from=builder --chown=app:app /app/packages /app/packages
COPY --from=builder --chown=app:app /app/profile-ui/package*.json ./
COPY --from=builder --chown=app:app /app/profile-ui/.next ./.next
COPY --from=builder --chown=app:app /app/profile-ui/node_modules ./node_modules
COPY --from=builder --chown=app:app /app/profile-ui/next.config.js ./next.config.js
COPY --from=builder --chown=app:app /app/profile-ui/public ./public

USER app
EXPOSE 3001
CMD ["node", "node_modules/next/dist/bin/next", "start", "-p", "3001"]
