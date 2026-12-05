# One image for every Node service, worker, simulator and the test runner.
# Compose chooses the entrypoint per container.
FROM node:24-alpine
WORKDIR /app
RUN corepack enable
# Fetch dependencies from the lockfile alone, so this layer is cached until the lockfile changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
RUN pnpm fetch
COPY . .
RUN pnpm install --offline --frozen-lockfile
ENV NODE_ENV=production
USER node
