FROM node:24-slim

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
ENV PLAYWRIGHT_BROWSERS_PATH="/ms-playwright"

RUN corepack enable && corepack prepare pnpm@12.18.0 --activate

WORKDIR /runner

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates libnss3-tools \
    && rm -rf /var/lib/apt/lists/*

RUN pnpm init \
    && pnpm add playwright-core@1.65.1 \
    && ./node_modules/.bin/playwright-core install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/* /root/.cache /tmp/*

RUN mkdir -p /work /work/out

WORKDIR /work
