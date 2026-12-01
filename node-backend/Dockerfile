FROM node:24.18.0-alpine

WORKDIR /app

ENV NODE_ENV=production \
	PORT=3001

RUN mkdir -p /app/data && chown node:node /app/data
COPY --chown=node:node src ./src

USER node

EXPOSE 3001

CMD ["node", "src/server.js"]
