# syntax=docker/dockerfile:1
# No npm dependencies — the image is just Node + our files.
#
# Two images from this file:
#   docker build -t kudash .                     the dashboard (default target)
#   docker build --target demo -t kudash:demo .  the same, on the bundled mock data:
#                                                       docker run -p 8080:8080, no cluster needed
FROM node:22-alpine AS app

WORKDIR /app
COPY package.json ./
COPY src/ ./src/
COPY public/ ./public/

ENV NODE_ENV=production \
    PORT=8080
EXPOSE 8080

# Built-in non-root "node" user (uid 1000) from the official image.
USER node
CMD ["node", "src/server.js"]

# Demo: a snapshot of a small k3d cluster (deploy/k3d) with some things broken
# on purpose. Timestamps move to "now" and usage moves on a wave, so it looks alive.
FROM app AS demo
COPY mock/ ./mock/
ENV KUBE_MOCK_DIR=/app/mock \
    CLUSTER_NAME="demo (k3d snapshot)" \
    DNS_LOOKUP=0 \
    TLS_PROBE=0

# The default target is the real dashboard.
FROM app
