# JobPond river daemon — node:22-alpine, zero extra dependencies.
FROM node:22-alpine

WORKDIR /app

# Copy the whole app (package.json, src/, app/, scripts/). No install step:
# the pool runs on Node's built-in node:sqlite, so there are no runtime deps.
COPY . .

ENV NODE_ENV=production \
    PORT=3000

EXPOSE 3000

# /healthz answers once the HTTP server is listening.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/daemon.mjs"]
