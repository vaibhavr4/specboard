# Multi-stage Dockerfile for the stateless Passive-E2EE Specboard Relay.
# End-to-end encrypted against a passive relay; self-host behind a TLS-terminating
# reverse proxy (Caddy, nginx, Fly.io, Cloud Run, etc.) for full trust.
#
# Build from the repository root:
#   docker build -f packages/relay/Dockerfile -t specboard-relay .
#
# Run behind a TLS reverse proxy:
#   docker run -p 4780:4780 \
#     -e SPECBOARD_RELAY_PUBLIC_HOST=relay.example.com \
#     -e SPECBOARD_RELAY_TRUST_PROXY=1 \
#     -e SPECBOARD_RELAY_AUTH_TOKEN=<optional-host-bearer-secret> \
#     -e SPECBOARD_RELAY_MAX_ROOMS_PER_IP=5 \
#     specboard-relay

FROM node:20-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY web ./web
COPY packages/relay ./packages/relay

RUN npm run build:web && npm run build:relay

FROM node:20-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV SPECBOARD_RELAY_HOST=0.0.0.0
ENV SPECBOARD_RELAY_PORT=4780
ENV SPECBOARD_RELAY_WEB_ROOT=/app/web/dist

RUN printf '{"name":"specboard-relay","private":true,"type":"module"}\n' > /app/package.json
COPY --from=builder /app/node_modules/ws /app/node_modules/ws
COPY --from=builder /app/packages/relay/dist /app/dist
COPY --from=builder /app/web/dist /app/web/dist

RUN chown -R node:node /app
USER node

EXPOSE 4780

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O - http://127.0.0.1:4780/health || exit 1

CMD ["node", "/app/dist/server.js"]
