# syntax=docker/dockerfile:1

# ---- 1. Build dependencies (full install for tsc) ----
FROM node:22-slim AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci

# ---- 2. Compile TypeScript ----
FROM node:22-slim AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

# ---- 3. Production dependencies only ----
FROM node:22-slim AS prod-deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev && npm cache clean --force

# ---- 4. Runtime ----
FROM node:22-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json ./
COPY --from=builder /app/dist ./dist
COPY db ./db
COPY public ./public
COPY assets ./assets

# Writable cache for regenerated receipt PNGs and logos (ephemeral on free tiers;
# durable logo/template data lives in Postgres).
RUN mkdir -p /app/data/logos /app/data/receipts \
  && chown -R node:node /app/data
USER node

EXPOSE 3000
CMD ["node", "dist/server.js"]
