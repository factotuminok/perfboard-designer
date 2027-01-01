# Perfboard Designer's project storage. Build from the repository root:
#   docker build -f server/Dockerfile -t perfboard-server .
# No dependencies to install: Node runs the TypeScript directly and ships SQLite.
FROM node:26-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8081 \
    DATA_DIR=/data

WORKDIR /app
COPY server/package.json ./
COPY server/src ./src

# The database lives here; a volume keeps it across containers.
RUN mkdir -p /data && chown node:node /data
VOLUME /data

USER node
EXPOSE 8081
CMD ["node", "src/server.ts"]
