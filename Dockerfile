# Builder stage
# TypeScript is compiled natively on the runner (the output is plain JS).
FROM --platform=$BUILDPLATFORM node:24-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# Production stage
FROM node:24-alpine AS production
# apk upgrade: security fixes newer than the base image
# poppler-utils: pdftoppm/pdfimages for pdf_page_image
RUN apk upgrade --no-cache && apk add --no-cache poppler-utils
# Docker-Secrets: NAME_FILE=/run/secrets/... wird beim Start zu NAME geladen
COPY --chmod=0755 env-secrets.sh /usr/local/bin/env-secrets

WORKDIR /app
COPY package.json package-lock.json ./
# Runtime dependencies are installed for the target platform: sharp ships
# native binaries per OS/CPU/libc (musl on Alpine), so node_modules cannot be
# copied over from the builder platform any more.
# npm is only needed for the install; removing it keeps its bundled packages
# (and their CVEs) out of the running container.
RUN npm ci --omit=dev && npm cache clean --force \
  && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
       /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
COPY --from=builder /app/build ./build

EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/env-secrets", "node", "build/index.js", "--http", "--port", "3000"]
