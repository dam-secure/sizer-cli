FROM node:20-bookworm-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src

RUN npm run build
RUN npm prune --omit=dev

FROM node:20-bookworm-slim AS runtime

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production
# Fail a clone instead of prompting. A credential prompt has no TTY in
# `docker run` and the container sits there with an empty stdout.
ENV GIT_TERMINAL_PROMPT=0
ENV GCM_INTERACTIVE=Never

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY README.md LICENSE ./

ENTRYPOINT ["node", "dist/cli.js"]
