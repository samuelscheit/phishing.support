# syntax=docker/dockerfile:1

# Multi-stage build for Next.js (Bun)

FROM oven/bun:1.4.2-debian AS base
WORKDIR /app

FROM base AS deps
# System deps needed for some native modules during install (kept in build
# stage). The browser-fabric dependency (github:samuelscheit/browser, public) is
# fetched as a GitHub tarball and needs no git.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY package.json bun.lock ./
RUN test "bun@$(bun --version)" = "$(bun -p 'require("./package.json").packageManager')" \
  && bun install --frozen-lockfile

FROM base AS builder

COPY --from=deps /app/node_modules ./node_modules

COPY . .

# Ensure Next builds in production mode
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
RUN --network=none bun run build


FROM base AS runner

# Fonts: evidence screenshots carry an address bar rendered from SVG text;
# without a font every glyph renders as an empty box.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates fontconfig fonts-dejavu-core \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production

RUN mkdir -p /app/data

COPY --from=builder /app/package.json ./
COPY --from=builder /app/bun.lock ./
COPY --from=builder /app/tsconfig.json ./
COPY --from=builder /app/next-env.d.ts ./
COPY --from=builder /app/next.config.ts ./
COPY --from=builder /app/public ./public
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/drizzle ./drizzle
COPY --from=builder /app/src ./src
COPY --from=builder /app/scripts ./scripts

EXPOSE 3000

CMD ["bun", "/app/src/server.ts"]
