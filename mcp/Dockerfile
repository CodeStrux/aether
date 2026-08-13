FROM docker.io/library/node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY src ./src
COPY README.md SKILL.md ./
RUN npm run build && npm prune --omit=dev --ignore-scripts

USER node
EXPOSE 8403
CMD ["node", "dist/main.js"]
