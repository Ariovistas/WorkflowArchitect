# syntax=docker/dockerfile:1
# WorkflowArchitect: one image with the API, the timer worker and the Angular studio.

# ---- 1. Angular studio
FROM node:22-alpine AS web
WORKDIR /build
COPY src/core ./src/core
COPY apps/web/package.json apps/web/package-lock.json ./apps/web/
RUN npm ci --prefix apps/web --no-audit --no-fund
COPY apps/web ./apps/web
RUN npm --prefix apps/web run build

# ---- 2. Server, core and CLI (TypeScript to JavaScript)
FROM node:22-alpine AS server
WORKDIR /build
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
COPY tests ./tests
RUN npx tsc -p tsconfig.json

# ---- 3. Runtime: no npm packages at all, runs as a non-root user
FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    WA_HOST=0.0.0.0 \
    WA_PORT=4170 \
    WA_DATA_DIR=/data \
    WA_STATIC_DIR=/app/web
WORKDIR /app
COPY package.json LICENSE ./
COPY --from=server /build/dist/src ./dist/src
COPY --from=web /build/apps/web/dist/workflowarchitect-web/browser ./web
COPY samples ./samples
COPY scripts/docker-entrypoint.sh /usr/local/bin/workflowarchitect-entrypoint
RUN chmod 0755 /usr/local/bin/workflowarchitect-entrypoint \
 && addgroup -S -g 10001 wa && adduser -S -u 10001 -G wa wa \
 && mkdir -p /data && chown wa:wa /data
USER wa
VOLUME ["/data"]
EXPOSE 4170
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:4170/api/v1/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["workflowarchitect-entrypoint"]
CMD ["serve"]
