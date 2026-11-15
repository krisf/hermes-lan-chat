FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server.js ./
COPY public ./public
ENV HOST=0.0.0.0 PORT=8898
EXPOSE 8898
USER node
# Liveness must pass the gate, so it authenticates with the container's own
# CHAT_USER/CHAT_PASS. Docker never RESTARTS on unhealthy — this is a signal
# the host watchdog (~/.hermes/scripts/lan-chat-watch.py) and humans act on.
HEALTHCHECK --interval=30s --timeout=6s --start-period=10s --retries=3 \
  CMD node -e 'const http=require("http");const a=Buffer.from((process.env.CHAT_USER||"")+":"+(process.env.CHAT_PASS||"")).toString("base64");http.get({host:"127.0.0.1",port:process.env.PORT||8898,path:"/api/health",headers:{Authorization:"Basic "+a},timeout:5000},r=>process.exit(r.statusCode===200?0:1)).on("error",()=>process.exit(1));'
CMD ["node", "server.js"]
