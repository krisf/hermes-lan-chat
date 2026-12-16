FROM node:22-bookworm-slim
# Base-image security refresh. The node:22-bookworm-slim TAG is current, but its
# baked Debian packages lag the security repo (16 HIGH os-pkgs at the 2026-12-15
# assessment: libc6/libpam/util-linux/libzstd family). Upgrade in-image so every
# rebuild starts from a patched base instead of inheriting the tag's snapshot.
RUN apt-get update \
 && apt-get upgrade -y \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server.js ./
COPY resolve-local-model.js ./
COPY public ./public
# Canadian IP blocks (ipdeny.com; refreshed weekly at runtime too). Baked so
# the geo-fence works even on a cold start with no network.
ADD https://www.ipdeny.com/ipblocks/data/countries/ca.zone /app/data/ca4.zone
ADD https://www.ipdeny.com/ipv6/ipaddresses/blocks/ca.zone /app/data/ca6.zone
RUN chown -R node:node /app/data
ENV HOST=0.0.0.0 PORT=8898
EXPOSE 8898
USER node
# Liveness must pass the gate, so it authenticates with the container's own
# CHAT_USER/CHAT_PASS. Docker never RESTARTS on unhealthy — this is a signal
# the host watchdog (~/.hermes/scripts/lan-chat-watch.py) and humans act on.
HEALTHCHECK --interval=30s --timeout=6s --start-period=10s --retries=3 \
  CMD node -e 'const http=require("http");const a=Buffer.from((process.env.CHAT_USER||"")+":"+(process.env.CHAT_PASS||"")).toString("base64");http.get({host:"127.0.0.1",port:process.env.PORT||8898,path:"/api/health",headers:{Authorization:"Basic "+a},timeout:5000},r=>process.exit(r.statusCode===200?0:1)).on("error",()=>process.exit(1));'
CMD ["node", "server.js"]
