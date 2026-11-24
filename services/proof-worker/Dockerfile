# Onair proof worker (creator video streams: frame grab, frame roots, commit_frames, Verify clip).
# Build context: services/proof-worker
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
# Static ffmpeg/ffprobe build (FFmpeg 7.1.1, GPL, with libx264 for PROOF_CLIP_MODE=encode): grabs
# the frames (mjpeg) and cuts the clip segments. No apt step, so the image builds offline from mirrors.
COPY --from=mwader/static-ffmpeg:7.1.1 /ffmpeg /ffprobe /usr/local/bin/
RUN mkdir -p /data && chown node:node /data
ENV NODE_ENV=production PORT=8791 PROOF_DATA_DIR=/data
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
USER node
VOLUME /data
# 8791: HTTP API. 1935+: RTMP listeners that LiveKit egress pushes to (one per LiveKit stream).
EXPOSE 8791
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
