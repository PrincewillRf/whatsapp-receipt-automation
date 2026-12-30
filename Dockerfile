FROM node:22-slim

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY tsconfig.json ./
COPY src ./src
COPY db ./db
COPY public ./public
COPY assets ./assets

# Build TypeScript (needs devDependencies temporarily)
FROM node:22-slim AS builder
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci || npm install
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY db ./db
COPY public ./public
COPY assets ./assets

RUN mkdir -p /app/data/logos /app/data/receipts

EXPOSE 3000
CMD ["node", "dist/server.js"]
