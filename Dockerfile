# Build the static app, then serve dist/ with nginx.
# The private library (CF_PRIVATE_DIR) is never part of the build context (.dockerignore)
# and the Vite plugin ignores it in builds.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM nginx:alpine
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
