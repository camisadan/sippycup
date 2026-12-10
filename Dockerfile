FROM node:24-bookworm-slim AS build

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ pkg-config && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm install --omit=dev

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libstdc++6 tini && rm -rf /var/lib/apt/lists/* \
  && groupadd --system sippycup && useradd --system --gid sippycup --home-dir /app sippycup
COPY --from=build --chown=sippycup:sippycup /app/node_modules ./node_modules
COPY --chown=sippycup:sippycup package.json ./package.json
COPY --chown=sippycup:sippycup src ./src
COPY --chown=sippycup:sippycup public ./public
COPY --chown=sippycup:sippycup config ./config
RUN mkdir -p /data && chown -R sippycup:sippycup /data
USER sippycup
EXPOSE 3000/tcp 5060/udp 5060/tcp 5061/tcp 20000-20100/udp
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD node -e "fetch('http://127.0.0.1:3000/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/index.js"]
