FROM node:24.18.0-alpine

WORKDIR /app

ENV NODE_ENV=production \
	PORT=3001

RUN mkdir -p /app/data && chown node:node /app/data
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --chown=node:node src ./src

USER node

EXPOSE 3001
EXPOSE 56000-56010/udp

CMD ["node", "src/server.js"]
