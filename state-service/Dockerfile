# Build it from the root of the repository, as it uses the SDK's packages from there:
#   docker build -f state-service/Dockerfile -t featurehub/state-service .
#
# There is nothing to compile for a particular processor, so the packages are built on the machine's own
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
RUN npm install -g pnpm@11
WORKDIR /sdk
COPY . .
RUN pnpm install --frozen-lockfile --filter 'featurehub-state-service...'
RUN pnpm --filter 'featurehub-state-service^...' run build
# injecting the workspace's packages is what lets it use the lockfile's versions
RUN pnpm --config.inject-workspace-packages=true --filter featurehub-state-service deploy --prod /app

FROM node:24-alpine
WORKDIR /app
COPY --from=build /app ./
ENV NODE_ENV=production
EXPOSE 8098
USER node
HEALTHCHECK --interval=10s --start-period=10s CMD wget -qO- "http://127.0.0.1:${PORT:-8098}/" || exit 1
CMD ["node", "index.js"]
