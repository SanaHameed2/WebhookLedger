# syntax=docker/dockerfile:1
FROM node:22-alpine AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /repo

FROM base AS build
COPY . .
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --filter @wl/api... --filter @wl/worker...
RUN pnpm --filter @wl/api... --filter @wl/worker... build
RUN pnpm --filter @wl/api deploy --legacy --prod /out
RUN mkdir -p /out/node_modules/@wl/worker && \
    cp -r /repo/apps/worker/dist /out/node_modules/@wl/worker/dist
RUN --mount=type=cache,id=npm,target=/root/.npm \
    mkdir -p /tmp/argon2 /out/node_modules/@node-rs/argon2 /out/node_modules/@node-rs/argon2-linux-x64-musl && \
    npm pack @node-rs/argon2@2.2.2 @node-rs/argon2-linux-x64-musl@2.2.2 --pack-destination /tmp/argon2 && \
    tar -xzf /tmp/argon2/node-rs-argon2-2.2.2.tgz --strip-components=1 -C /out/node_modules/@node-rs/argon2 && \
    tar -xzf /tmp/argon2/node-rs-argon2-linux-x64-musl-2.2.2.tgz --strip-components=1 -C /out/node_modules/@node-rs/argon2-linux-x64-musl && \
    rm -rf /tmp/argon2

# One-shot migration job: `docker build --target migrate`. Runs as wl_owner, never at API runtime.
FROM base AS migrate
COPY . .
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --filter @wl/db...
CMD ["pnpm", "--filter", "@wl/db", "migrate"]

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]