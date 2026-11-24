# Onair house runner (Botball, Engine Room, Higher or Lower Live) plus its watchdog.
# Build context: the repository root (the runner imports packages/house-sim by path).
#   docker build -f services/house-runner/Dockerfile .
# Node 22.18+ runs the TypeScript sources directly.
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY packages/house-sim/package.json packages/house-sim/package-lock.json packages/house-sim/
RUN cd packages/house-sim && npm ci --omit=dev
COPY services/house-runner/package.json services/house-runner/package-lock.json services/house-runner/
RUN cd services/house-runner && npm ci --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production PORT=8090 DATA_DIR=/data
WORKDIR /app
COPY --from=deps /app/packages/house-sim/node_modules ./packages/house-sim/node_modules
COPY --from=deps /app/services/house-runner/node_modules ./services/house-runner/node_modules
COPY packages/house-sim/package.json ./packages/house-sim/
COPY packages/house-sim/src ./packages/house-sim/src
COPY packages/house-sim/node ./packages/house-sim/node
COPY services/house-runner/package.json ./services/house-runner/
COPY services/house-runner/src ./services/house-runner/src
# Bundles, resume state, the private pack secrets and the call map live here: mount a volume.
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
WORKDIR /app/services/house-runner
USER node
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# The watchdog restarts the runner from its last committed window if it dies or stops beating.
CMD ["node", "src/watchdog.ts"]
