FROM node:24-alpine

WORKDIR /app
ENV NODE_ENV=production \
    PANEL_HOST=0.0.0.0 \
    PANEL_PORT=8080 \
    QQBOT_DATA_DIR=/app/data

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY public ./public
COPY plugins ./plugins

RUN mkdir -p /app/data && chown -R node:node /app/data /app/plugins
USER node

EXPOSE 8080
VOLUME ["/app/data"]
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1

CMD ["node", "src/main.ts"]
