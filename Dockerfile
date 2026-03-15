FROM node:20-slim

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src/ ./src/

RUN npm run build

# Copy default config (bot settings are managed via Telegram at runtime)
COPY config.default.json ./config.json

CMD ["node", "dist/index.js"]
