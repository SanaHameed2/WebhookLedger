# syntax=docker/dockerfile:1
FROM node:22-alpine AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /repo

FROM base AS build
COPY . .
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --filter @wl/api...
RUN pnpm --filter @wl/api... build
RUN pnpm --filter @wl/api deploy --legacy --prod /out
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    npm install --no-save --no-audit --no-fund --prefix /out @node-rs/argon2-linux-x64-musl@2.2.2

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]