# JobPond river daemon — node:22-alpine, zero extra dependencies.
FROM node:22-alpine

WORKDIR /app

# Install dependencies first (issue #22: PR #7 added sqlite-vec as a runtime
# dependency — `COPY . .` alone shipped no node_modules and the daemon died
# with ERR_MODULE_NOT_FOUND before /healthz could start). Copying the manifests
# before the app keeps node_modules in its own cache layer.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy the app (src/, app/, scripts/).
COPY . .

ENV NODE_ENV=production \
    PORT=3000

EXPOSE 3000

# /healthz answers once the HTTP server is listening.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/daemon.mjs"]
