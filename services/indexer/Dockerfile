# Onair indexer (ingester + REST/WS API) and keeper; one image, two commands.
# Build context: services/indexer. Node 22.18+ runs the TypeScript sources directly.
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY migrations ./migrations
COPY src ./src
# The settler's state (its daily budget file) lives on a named volume mounted at /data: the path must exist and belong to node in the
# image, or Docker creates the volume root-owned and the unprivileged settler cannot write it.
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8080
# The keeper runs the same image with: node src/keeper/main.ts (no HTTP port; override the healthcheck).
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/main.ts"]
