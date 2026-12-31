# Nuvio Web in one container. Build the app first (see web.yml or README.md); this packs it.
FROM node:22-bookworm-slim AS build
WORKDIR /src/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY server/ ./
RUN npm run build && npm prune --omit=dev
COPY web/deploy/precompress.mjs /src/
COPY web/build/dist/wasmJs/productionExecutable /src/app
RUN node /src/precompress.mjs /src/app

FROM node:22-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates tini \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production PORT=8080 DATA_PATH=/data WEB_DIST_PATH=/app/web
WORKDIR /app
COPY --from=build /src/app ./web
COPY --from=build /src/server/node_modules ./server/node_modules
COPY --from=build /src/server/dist ./server/dist
COPY server/package.json ./server/package.json
COPY LICENSE ./
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --start-interval=2s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server/dist/main.js"]
