# Build context is the repo root (npm workspaces).
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/backend/package.json packages/backend/
RUN npm ci --workspace @relay/backend --include-workspace-root
COPY packages/backend packages/backend
RUN npm run build --workspace @relay/backend

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY packages/backend/package.json packages/backend/
RUN npm ci --workspace @relay/backend --omit=dev && npm cache clean --force
COPY --from=build /app/packages/backend/dist packages/backend/dist
COPY packages/web packages/web
WORKDIR /app/packages/backend
EXPOSE 3000
CMD ["node", "dist/index.js"]
