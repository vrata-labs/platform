FROM node:22-bookworm-slim AS build

WORKDIR /app

COPY . .

RUN corepack enable
RUN pnpm install --frozen-lockfile --config.node-linker=hoisted
RUN pnpm --filter @vrata/shared-types build && pnpm --filter @vrata/templates build && pnpm --filter @vrata/asset-pipeline build && pnpm --filter @vrata/room-plugin-sdk build && pnpm --filter @vrata/runtime-web build && pnpm --filter @vrata/control-plane build && pnpm --filter @vrata/api build
RUN node tools/plugin-runtime-assets.mjs --verify
RUN pnpm prune --prod --config.confirmModulesPurge=false --config.node-linker=hoisted

FROM node:22-bookworm-slim AS runtime
LABEL io.vrata.identity-protocol-floor-guard="1"
LABEL io.vrata.room-plugin-formats="1,2"
LABEL io.vrata.room-record-reader="2"
LABEL io.vrata.frame-token-codec="2"
LABEL io.vrata.media-identity-codec="2"
LABEL io.vrata.media-screen-reconciler="2"
LABEL io.vrata.media-codec-boundary="3"
LABEL io.vrata.media-namespace-rotation="1"

ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/api/package.json ./apps/api/package.json
COPY --from=build /app/apps/api/dist ./apps/api/dist
COPY --from=build /app/tools/seed-staging-template-fixtures.mjs ./tools/
COPY --from=build /app/tests/e2e/staging-legacy-fixtures.json ./tests/e2e/
COPY --from=build /app/packages/shared-types/package.json ./packages/shared-types/package.json
COPY --from=build /app/packages/shared-types/dist ./packages/shared-types/dist
COPY --from=build /app/packages/shared-types/package.json ./node_modules/@vrata/shared-types/package.json
COPY --from=build /app/packages/shared-types/dist ./node_modules/@vrata/shared-types/dist
COPY --from=build /app/packages/templates/package.json ./packages/templates/package.json
COPY --from=build /app/packages/templates/dist ./packages/templates/dist
COPY --from=build /app/packages/templates/package.json ./node_modules/@vrata/templates/package.json
COPY --from=build /app/packages/templates/dist ./node_modules/@vrata/templates/dist
COPY --from=build /app/packages/asset-pipeline/package.json ./packages/asset-pipeline/package.json
COPY --from=build /app/packages/asset-pipeline/bin ./packages/asset-pipeline/bin
COPY --from=build /app/packages/asset-pipeline/dist ./packages/asset-pipeline/dist
COPY --from=build /app/packages/asset-pipeline/package.json ./node_modules/@vrata/asset-pipeline/package.json
COPY --from=build /app/packages/asset-pipeline/bin ./node_modules/@vrata/asset-pipeline/bin
COPY --from=build /app/packages/asset-pipeline/dist ./node_modules/@vrata/asset-pipeline/dist
COPY --from=build /app/packages/room-plugin-sdk/package.json ./packages/room-plugin-sdk/package.json
COPY --from=build /app/packages/room-plugin-sdk/dist ./packages/room-plugin-sdk/dist
COPY --from=build /app/packages/room-plugin-sdk/package.json ./node_modules/@vrata/room-plugin-sdk/package.json
COPY --from=build /app/packages/room-plugin-sdk/dist ./node_modules/@vrata/room-plugin-sdk/dist
COPY --from=build /app/apps/runtime-web/dist ./apps/runtime-web/dist
RUN test -s apps/runtime-web/dist/room-page-admin-v1.js && test -s apps/runtime-web/dist/room-page-admin-v1.css
COPY --from=build /app/apps/runtime-web/public ./apps/runtime-web/public
COPY --from=build /app/apps/control-plane/dist ./apps/control-plane/dist

EXPOSE 4000

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 CMD node -e "fetch('http://127.0.0.1:' + (process.env.API_PORT || '4000') + '/health').then((r) => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1))"

CMD ["node", "apps/api/dist/index.js"]
