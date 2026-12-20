# NIRAPAD application image (architecture v3.0, section 13: documented containers for local development).
# Build: docker build -t nirapad:local .
FROM node:22-alpine

ARG GIT_COMMIT=unknown
ARG BUILD_VERSION=unknown

LABEL org.opencontainers.image.revision=$GIT_COMMIT \
      org.opencontainers.image.version=$BUILD_VERSION \
      org.opencontainers.image.title="NIRAPAD"

RUN apk upgrade --no-cache
RUN npm install -g npm@latest && npm cache clean --force

ENV NODE_ENV=production \
    PORT=8080 \
    NIRAPAD_CODE_COMMIT=$GIT_COMMIT
WORKDIR /app

# The app has no npm runtime dependencies; devDependencies (pg, puppeteer-core) are only for tests.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /root/.npm

COPY services ./services
COPY packages ./packages
COPY apps ./apps
COPY web ./web
COPY config ./config
COPY contracts ./contracts
COPY design-system ./design-system
COPY db ./db
COPY data/synthetic ./data/synthetic

RUN addgroup -S -g 10001 nirapad \
 && adduser -S -D -H -u 10001 -G nirapad nirapad \
 && mkdir -p /app/.data /app/data/blobs \
 && chown -R nirapad:nirapad /app/.data /app/data/blobs
USER 10001

EXPOSE 8080
VOLUME ["/app/.data", "/app/data/blobs"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "services/api/index.js"]
