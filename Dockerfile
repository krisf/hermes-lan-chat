FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server.js ./
COPY public ./public
ENV HOST=0.0.0.0 PORT=8898
EXPOSE 8898
USER node
CMD ["node", "server.js"]
