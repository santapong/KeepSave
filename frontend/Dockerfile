# Build stage. Digest-pinned for supply-chain integrity (INF-2).
FROM node:24.21.0-alpine@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1 AS build
# tag: node:24.21.0-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

# nginx-unprivileged runs the master + workers as uid 101 with no root
# anywhere in the stack (per audit S-M8). Listens on a non-privileged
# port out of the box, matching our 3000 in nginx.conf. Only relevant
# for the Option-C self-hosted path - the Vercel deploy ignores this
# image entirely.
#
# The upstream unprivileged stable releases moved to the nginx namespace.
# This digest already has PCRE2 10.49. Keep the Alpine fixes explicit until
# the upstream image incorporates them, then refresh the digest and rescan.
FROM nginx/nginx-unprivileged:1.30.9-alpine-slim@sha256:68069c02fe0c6c463c156022a2f082488504adef547c2423e94e01e1d92646fd
# tag: nginx/nginx-unprivileged:1.30.9-alpine-slim
USER 0
RUN apk add --no-cache busybox=1.37.0-r35 busybox-binsh=1.37.0-r35 ssl_client=1.37.0-r35 zlib=1.4-r0
COPY --from=build /app/dist /usr/share/nginx/html
COPY --chmod=0644 nginx.conf /etc/nginx/conf.d/default.conf
COPY --chmod=0644 nginx-backend.conf /etc/nginx/keepsave/backend.conf
# An intermediate directory created by COPY can inherit the file mode. Set
# search permission explicitly, then test the final image as the runtime user.
RUN chmod 0755 /etc/nginx/keepsave
USER 101
RUN test -r /etc/nginx/keepsave/backend.conf && test -r /etc/nginx/conf.d/default.conf && test -r /usr/share/nginx/html/index.html
EXPOSE 3000
CMD ["nginx", "-g", "daemon off;"]
