# Builder stage
# TypeScript is compiled natively on the runner (the output is plain JS).
FROM --platform=$BUILDPLATFORM node:20-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# Production stage
FROM node:20-alpine AS production
# poppler-utils: pdftoppm/pdfimages for pdf_page_image
RUN apk add --no-cache poppler-utils
# Docker-Secrets: NAME_FILE=/run/secrets/... wird beim Start zu NAME geladen
COPY --chmod=0755 env-secrets.sh /usr/local/bin/env-secrets

WORKDIR /app
COPY package.json package-lock.json ./
# Runtime dependencies are installed for the target platform: sharp ships
# native binaries per OS/CPU/libc (musl on Alpine), so node_modules cannot be
# copied over from the builder platform any more.
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder /app/build ./build

EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/env-secrets", "node", "build/index.js", "--http", "--port", "3000"]
