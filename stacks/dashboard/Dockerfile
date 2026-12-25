FROM node:22-alpine
RUN apk add --no-cache ipmitool net-snmp-tools
WORKDIR /app
COPY server.js telegram.js overrides.json bookmarks.json ./
COPY lib ./lib
COPY drivers ./drivers
COPY public ./public
ENV NODE_ENV=production PORT=3000
EXPOSE 3000
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" || exit 1
CMD ["node", "server.js"]
