# Railway deployment wrapper for the Baileys Gateway.
# The source bundle is stored as ordered binary fragments in deployment/.
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends xz-utils \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /tmp
COPY deployment/ /tmp/deployment/

RUN cat /tmp/deployment/baileys-bundle-*.part > /tmp/baileys-gateway.tar.xz \
 && mkdir -p /app \
 && tar -xJf /tmp/baileys-gateway.tar.xz -C /app --strip-components=1 \
 && rm -rf /tmp/deployment /tmp/baileys-gateway.tar.xz

WORKDIR /app
RUN npm install --omit=dev --no-audit --no-fund

ENV NODE_ENV=production
ENV DATA_DIR=/data
ENV AUTH_DIR=/data/auth
ENV STATE_FILE=/data/gateway-state.json

EXPOSE 8080
CMD ["npm", "start"]
