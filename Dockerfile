# Build the embeddable module, then serve dist/ with nginx (`/` redirects to the studio).
# The private library (CF_PRIVATE_DIR) is never part of the build context (.dockerignore)
# and the Vite plugin ignores it in builds.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# The embeddable module dist/embed/card-forge.js with its dist/assets/ (docs/embed.md).
RUN npm run build

# The runtime published library is bind-mounted read-only at /usr/share/nginx/html/published
# (docker-compose.yml). The stock entrypoint runs docker/published-index.sh before nginx
# starts; it writes /published/index.json and keeps it fresh (docs/design.md, section 10).
FROM nginx:alpine
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY docker/published-index.sh /docker-entrypoint.d/40-cf-published-index.sh
RUN chmod 755 /docker-entrypoint.d/40-cf-published-index.sh
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
