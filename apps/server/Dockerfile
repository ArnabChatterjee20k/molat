# molat-server. Build from the repo root: docker build -f apps/server/Dockerfile .
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY . .
RUN npm ci --omit=dev --workspace @molat/server --include-workspace-root=false && npm cache clean --force
USER node
WORKDIR /app/apps/server
EXPOSE 8080
# Node 24 strips the TypeScript types itself; there is no build step.
CMD ["node", "src/main.ts"]
