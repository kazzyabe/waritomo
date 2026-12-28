FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

FROM postgres:16-bookworm
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && test -s /etc/ssl/certs/ca-certificates.crt
WORKDIR /app
COPY --from=deps /usr/local/bin/node /usr/local/bin/node
COPY --from=deps /app/ /app/
COPY src/ ./src/
COPY scripts/ ./scripts/
USER postgres
RUN node --version && pg_dump --version && pg_restore --version && initdb --version
ENTRYPOINT ["node", "scripts/db-backup.js"]
