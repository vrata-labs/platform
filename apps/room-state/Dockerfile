FROM node:22-bookworm-slim AS build

WORKDIR /app

COPY . .

RUN corepack enable
RUN pnpm install --frozen-lockfile --config.node-linker=hoisted
RUN pnpm --filter @vrata/room-state... build
RUN pnpm prune --prod --config.confirmModulesPurge=false --config.node-linker=hoisted

FROM node:22-bookworm-slim AS runtime
LABEL io.vrata.identity-protocol-floor-guard="1"
LABEL io.vrata.room-plugin-formats="1,2"

ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /app/package.json ./package.json
# Includes the hoisted QuickJS core, @jitl loader, FFI and WASM used by dist/plugins/transition-worker.js.
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/room-state/package.json ./apps/room-state/package.json
COPY --from=build /app/apps/room-state/dist ./apps/room-state/dist
COPY --from=build /app/packages/room-plugin-sdk/package.json ./packages/room-plugin-sdk/package.json
COPY --from=build /app/packages/room-plugin-sdk/dist ./packages/room-plugin-sdk/dist
COPY --from=build /app/packages/room-plugin-sdk/package.json ./node_modules/@vrata/room-plugin-sdk/package.json
COPY --from=build /app/packages/room-plugin-sdk/dist ./node_modules/@vrata/room-plugin-sdk/dist
COPY --from=build /app/packages/shared-types/package.json ./packages/shared-types/package.json
COPY --from=build /app/packages/shared-types/dist ./packages/shared-types/dist
COPY --from=build /app/packages/shared-types/package.json ./node_modules/@vrata/shared-types/package.json
COPY --from=build /app/packages/shared-types/dist ./node_modules/@vrata/shared-types/dist
COPY --from=build /app/infra/docker/plugin-runtime.lock.json ./infra/docker/plugin-runtime.lock.json
RUN --mount=type=bind,from=build,source=/app/tools,target=/app/tools \
    node tools/plugin-runtime-assets.mjs --verify-server

EXPOSE 2567

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 CMD node -e "fetch('http://127.0.0.1:' + (process.env.ROOM_STATE_PORT || '2567') + '/health').then((r) => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1))"

CMD ["node", "apps/room-state/dist/index.js"]
