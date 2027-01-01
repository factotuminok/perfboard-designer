# The editor as static files served by nginx, built from this checkout (build context: the repo root).
# Self-contained build: `off` turns off the features that call the public perfboarddesigner.com
# services (short links, Sign in with Google, published builds). The editor keeps designs in the
# browser's own storage and in project files, and saves them to the project storage server (server/)
# that the ingress serves under /api on the same host.
FROM node:26-alpine AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ENV PERFBOARD_PROJECTS_URL=off PERFBOARD_GOOGLE_CLIENT_ID=off PERFBOARD_BUILDS_URL=off PERFBOARD_SERVER_URL=/api
RUN npm run build

FROM docker.io/nginxinc/nginx-unprivileged:1.30-alpine
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /src/dist /usr/share/nginx/html
EXPOSE 8080
