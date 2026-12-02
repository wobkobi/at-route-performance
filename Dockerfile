# Self-hosted image: the Next.js standalone server, plus scripts/scheduler.ts
# for the scheduler container. Built by .github/workflows/docker.yml and run on
# the NAS by docker/compose.yaml.
#
# Debian rather than Alpine: Prisma picks its query engine by libc and OpenSSL,
# and the one generated in the build stage has to be the one the runtime loads.

ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-bookworm-slim AS base
# Prisma reads the OpenSSL version at generate time and at runtime; without the
# library it guesses 1.1 and the engine fails to load.
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

FROM base AS deps
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma
# simple-git-hooks would try to install into a .git that is not there.
RUN SKIP_SIMPLE_GIT_HOOKS=1 npm ci --no-audit --no-fund

FROM base AS build
# Both are inlined or prerendered at build time, so they have to be here and not
# only on the running container: SITE_URL names the origin in the sitemap,
# robots.txt and share cards; the CARTO key ships in the client bundle.
ARG SITE_URL
ARG NEXT_PUBLIC_CARTO_API_KEY
# The commit, as Next's deployment ID: a browser holding one build that meets a
# response from another (a prefetch the CDN cached before a deploy) reloads the
# page instead of mixing the two.
ARG DEPLOYMENT_ID
ENV SITE_URL=${SITE_URL} NEXT_PUBLIC_CARTO_API_KEY=${NEXT_PUBLIC_CARTO_API_KEY}   NEXT_DEPLOYMENT_ID=${DEPLOYMENT_ID}
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM base AS runtime
# Read again at runtime by every page rendered on request (the sitemap among them).
ARG SITE_URL
ENV SITE_URL=${SITE_URL}
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 SPOOL_DIR=/data/spool
# Owned by node so the container can write here when nothing is mounted. A host
# bind mount keeps the host folder's owner instead, so that folder has to be
# chowned to 1000:1000 (node) on the host.
RUN mkdir -p /app/.next/cache /data/spool && chown -R node:node /app /data
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public
COPY --chown=node:node scripts/scheduler.ts ./scheduler.ts
USER node
EXPOSE 3000
# robots.txt is static, so a database outage does not read as an unhealthy app.
HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/robots.txt').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "server.js"]
