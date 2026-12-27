FROM node:20-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    dumb-init \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY bot.js greeting-classifier.js connection-health.js chat-identity.js unlink-alert.js whatsapp-baileys.js ./

ENV CONFIG_PATH=/data/config.json
ENV STATE_PATH=/data/state.json
ENV SESSION_PATH=/data/session

VOLUME ["/data"]

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "bot.js"]
