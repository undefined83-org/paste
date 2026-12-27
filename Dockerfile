# syntax=docker/dockerfile:1.7
#
# paste: SvelteKit (adapter-node) server + the operator CLIs, one image.
# Drop-in replacement for the Go image pinned by deployment
# paste/release.yaml: same port (8080), same env contract (LISTEN, PUBLIC_URL,
# DATA_DIR, MAX_BODY_BYTES, TRUST_PROXY, ...), same /data volume, same uid
# 1000, same `paste-admin` command on PATH, nothing written outside /data and
# /tmp (readOnlyRootFilesystem-safe).

# Debian 13 (trixie) for both stages, so the native better-sqlite3 build links
# against the runtime's glibc. Bookworm's ffmpeg 5.1, zlib1g, libxml2, glib and
# libaom carried CRITICAL/HIGH findings with no Debian fix (apps-gitops#279).
ARG NODE_IMAGE=node:22-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298

# ---- build ---------------------------------------------------------------
FROM ${NODE_IMAGE} AS build
# better-sqlite3 is native: prebuild-install normally fetches a prebuilt
# binary; the toolchain is the fallback when none matches.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app

COPY package.json package-lock.json ./
COPY vendor/paste-auth-1.2.3.tgz ./vendor/paste-auth-1.2.3.tgz
RUN --mount=type=cache,target=/root/.npm npm ci

COPY . .
# `npm run build` = the SvelteKit app (build/) + the CLI bundles
# (build/scripts/admin.js, build/scripts/verify-restore.js, build/scripts/worker.js).
RUN npm run build \
 && npm prune --omit=dev

# ---- runtime -------------------------------------------------------------
FROM ${NODE_IMAGE}
LABEL io.modelcontextprotocol.server.name="io.github.undefined83-org/paste"
ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/build ./build
COPY --from=build /app/scripts/start.js ./scripts/start.js

# ffprobe reads what is inside each uploaded video (paste#9: codec, profile, bit depth), so
# the page can tell a viewer whose browser cannot play it, and the owner which formats many
# browsers cannot play. ffmpeg (the same package) converts them to H.264 later in #9.
# `apt-get upgrade` takes Debian security fixes newer than the base image.
# SECURITY_REFRESH is part of this step's cache key: change it to the current date to
# take new Debian fixes when the base image digest has not moved (apps-gitops#279).
ARG SECURITY_REFRESH=2026-11-23
RUN echo "security refresh ${SECURITY_REFRESH}" \
 && apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*

# Nothing at runtime runs npm or npx; the bundled copy only carries scanner
# findings (apps-gitops#279).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# Same command names the Go image shipped (`paste`, `paste-admin`), plus
# verify-restore and paste-worker (paste#38: the conversion worker, run as a
# second container in the pod with `command: [paste-worker]`), so `kubectl exec deploy/paste -- paste-admin mint-token ...`
# and `docker compose exec paste paste-admin ...` keep working unchanged.
RUN printf '#!/bin/sh\nexec node /app/scripts/start.js "$@"\n' > /usr/local/bin/paste \
 && printf '#!/bin/sh\nexec node /app/build/scripts/admin.js "$@"\n' > /usr/local/bin/paste-admin \
 && printf '#!/bin/sh\nexec node /app/build/scripts/verify-restore.js "$@"\n' > /usr/local/bin/verify-restore \
 && printf '#!/bin/sh\nexec node /app/build/scripts/worker.js "$@"\n' > /usr/local/bin/paste-worker \
 && chmod 0755 /usr/local/bin/paste /usr/local/bin/paste-admin /usr/local/bin/verify-restore /usr/local/bin/paste-worker \
 && mkdir -p /data && chown node:node /data

# The base image's `node` user is uid/gid 1000, matching the Go image and
# the HelmRelease's runAsUser/runAsGroup/fsGroup.
USER node

# scripts/start.js maps these onto adapter-node's variables before the server
# loads: LISTEN ":8080" -> HOST 0.0.0.0 / PORT 8080, PUBLIC_URL -> ORIGIN,
# TRUST_PROXY -> PROTOCOL_HEADER/HOST_HEADER/ADDRESS_HEADER (X-Forwarded-*).
# BODY_SIZE_LIMIT is disabled because the app enforces MAX_BODY_BYTES itself.
ENV LISTEN=:8080 \
    DATA_DIR=/data \
    BODY_SIZE_LIMIT=Infinity
EXPOSE 8080
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# Node runs as PID 1; adapter-node installs its own SIGTERM/SIGINT handlers
# for graceful shutdown.
ENTRYPOINT ["node", "/app/scripts/start.js"]
