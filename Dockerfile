# syntax=docker/dockerfile:1
FROM node:22-alpine AS web
WORKDIR /w
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npx tsc -p tsconfig.json

FROM node:22-alpine AS api
WORKDIR /b
COPY backend/package.json backend/package-lock.json ./
RUN npm ci
COPY backend/tsconfig.json ./
COPY backend/src ./src
RUN npx tsc -p tsconfig.json && npm prune --omit=dev

FROM node:22-alpine
ENV NODE_ENV=production STATIC_DIR=/app/public PORT=3000
WORKDIR /app
COPY --from=api /b/node_modules ./node_modules
COPY --from=api /b/dist ./dist
COPY backend/package.json ./
COPY backend/migrations ./migrations
COPY index.html ./public/index.html
COPY css ./public/css
COPY --from=web /w/js ./public/js
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s CMD wget -qO- http://127.0.0.1:3000/health || exit 1
CMD ["node", "dist/index.js"]
