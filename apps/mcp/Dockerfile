# Build context must be the repo root so the workspace and lockfile are visible.
# Build with: docker build -f apps/mcp/Dockerfile -t mcp .
#
# Unlike the other apps, this one runs two more apps' code in-process (Crate's
# and Pantry's route tables and repos), so their sources come along.

FROM node:20-alpine AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable && corepack prepare pnpm@9.0.0 --activate

# ---- builder: install all workspace deps and build the SPA bundle.
FROM base AS builder
WORKDIR /repo

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY packages/db-clients/package.json packages/db-clients/
COPY packages/auth-client/package.json packages/auth-client/
COPY packages/auth-ui/package.json packages/auth-ui/
COPY packages/service-kit/package.json packages/service-kit/
COPY apps/crate/package.json apps/crate/
COPY apps/pantry/package.json apps/pantry/
COPY apps/mcp/package.json apps/mcp/

RUN pnpm install --frozen-lockfile

COPY packages/db-clients packages/db-clients
COPY packages/auth-client packages/auth-client
COPY packages/auth-ui packages/auth-ui
COPY packages/service-kit packages/service-kit
COPY apps/crate/src apps/crate/src
COPY apps/pantry/src apps/pantry/src
COPY apps/mcp apps/mcp

RUN pnpm --filter @stack/mcp build:web

# Drop dev deps so node_modules is production-only.
RUN pnpm install --frozen-lockfile --prod

# ---- runner: minimal image with prod deps + sources tsx needs at runtime.
FROM base AS runner
WORKDIR /app
ENV NODE_ENV=production

# Workspace metadata so pnpm resolves @stack/db-clients via the symlink we copy.
COPY --from=builder /repo/pnpm-workspace.yaml /repo/package.json ./
COPY --from=builder /repo/node_modules ./node_modules
COPY --from=builder /repo/packages/db-clients ./packages/db-clients
COPY --from=builder /repo/packages/auth-client ./packages/auth-client
COPY --from=builder /repo/packages/service-kit ./packages/service-kit
COPY --from=builder /repo/apps/crate/package.json ./apps/crate/package.json
COPY --from=builder /repo/apps/crate/src ./apps/crate/src
COPY --from=builder /repo/apps/crate/node_modules ./apps/crate/node_modules
COPY --from=builder /repo/apps/pantry/package.json ./apps/pantry/package.json
COPY --from=builder /repo/apps/pantry/src ./apps/pantry/src
COPY --from=builder /repo/apps/pantry/node_modules ./apps/pantry/node_modules
COPY --from=builder /repo/apps/mcp/package.json ./apps/mcp/package.json
COPY --from=builder /repo/apps/mcp/src ./apps/mcp/src
COPY --from=builder /repo/apps/mcp/migrations ./apps/mcp/migrations
COPY --from=builder /repo/apps/mcp/web/dist ./apps/mcp/web/dist
COPY --from=builder /repo/apps/mcp/node_modules ./apps/mcp/node_modules

EXPOSE 3107
WORKDIR /app/apps/mcp
CMD ["pnpm", "start"]
