FROM docker.io/library/node:22-alpine

WORKDIR /app/upto-stellar

COPY upto-stellar/package.json upto-stellar/package-lock.json ./
RUN npm ci --ignore-scripts

COPY upto-stellar/tsconfig.json ./
COPY upto-stellar/src ./src
COPY upto-stellar/spec ./spec
COPY upto-stellar/fixtures ./fixtures
RUN npm run build && npm prune --omit=dev

WORKDIR /app/facilitator

COPY facilitator/package.json facilitator/package-lock.json ./
RUN npm ci --ignore-scripts

COPY facilitator/tsconfig.json ./
COPY facilitator/src ./src
COPY facilitator/migrations ./migrations
RUN ./node_modules/.bin/tsc && npm prune --omit=dev

COPY ui /app/ui

USER node
EXPOSE 8402
CMD ["node", "dist/main.js"]
