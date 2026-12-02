FROM node:24-slim AS builder

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

RUN corepack enable && corepack prepare pnpm@12.18.0 --activate

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .

# The image carries exactly the files of the CLI package, so the docs it ships find the pages they link to.
RUN pnpm pack --pack-destination /tmp \
    && mkdir /package \
    && tar -xzf /tmp/nook-*.tgz -C /package --strip-components=1 \
    && pnpm prune --prod

FROM node:24-slim

LABEL org.opencontainers.image.source="https://github.com/stavarengo/nook" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production
ENV NOOK_DATA_DIR=/data
ENV NOOK_PORT=8080

WORKDIR /app

COPY --from=builder /package ./
COPY --from=builder /app/node_modules ./node_modules

RUN chmod +x /app/bin/nook.js \
    && ln -s /app/bin/nook.js /usr/local/bin/nook \
    && mkdir -p /data \
    && chown node:node /data \
    && chmod 700 /data

USER node

VOLUME ["/data"]
EXPOSE 8080

# While starting, probe every second so the proxy routes to a new or restarted container as soon as it answers.
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --start-interval=1s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.NOOK_PORT || '8080') + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["nook", "serve"]
