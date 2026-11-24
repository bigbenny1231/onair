# Onair relay: house feed fan-out, Onair Bridge feeds and room chat on one port.
# Build context: the repository root (the relay checks Bridge frames with apps/bridge's own protocol code).
#   docker build -f services/relay/Dockerfile .
# Node 22.18+ runs the TypeScript sources directly.
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY apps/bridge/package.json apps/bridge/package-lock.json apps/bridge/
RUN cd apps/bridge && npm ci --omit=dev --omit=optional
COPY services/relay/package.json services/relay/package-lock.json services/relay/
RUN cd services/relay && npm ci --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production PORT=8795
WORKDIR /app
COPY --from=deps /app/apps/bridge/node_modules ./apps/bridge/node_modules
COPY --from=deps /app/services/relay/node_modules ./services/relay/node_modules
COPY apps/bridge/package.json ./apps/bridge/
COPY apps/bridge/src ./apps/bridge/src
COPY services/relay/package.json ./services/relay/
COPY services/relay/src ./services/relay/src
RUN mkdir -p /data && chown node:node /data
WORKDIR /app/services/relay
USER node
EXPOSE 8795
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/main.ts"]
