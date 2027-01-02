# The MCP server over Streamable HTTP (mcp/src/http.ts) for a private deployment, built from this checkout
# (build context: the repo root; mcp/Dockerfile.dockerignore says what is sent):
#   docker build -f mcp/Dockerfile -t perfboard-mcp .
#   docker run -e MCP_API_KEY=<at least 32 characters> -p 8090:8090 perfboard-mcp
# or, with a project storage server that has accounts, each person's own API key:
#   docker run -e PERFBOARD_SERVER_URL=http://<storage server>:8081 -p 8090:8090 perfboard-mcp
# The bundle holds the server, the editor's shared code and the MCP SDK, so the root's dependencies are not
# installed: only mcp/'s own, which the build needs.
FROM node:26-alpine AS build
WORKDIR /src
COPY mcp/package.json mcp/package-lock.json mcp/
RUN cd mcp && npm ci
COPY src src
COPY assets assets
COPY docs docs
COPY examples examples
COPY mcp mcp
RUN cd mcp && node build.mjs

FROM node:26-alpine
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8090
WORKDIR /app
# http.js starts person-worker.js beside itself, and both read resvg.wasm there for the PNG pictures.
COPY --from=build /src/mcp/dist/http.js /src/mcp/dist/person-worker.js /src/mcp/dist/resvg.wasm ./dist/
USER node
EXPOSE 8090
CMD ["node", "dist/http.js"]
