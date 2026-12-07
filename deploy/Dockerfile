# Fairseat services image: the four TypeScript services plus the Web3 ID issuer CLI.
FROM rust:1.98-bookworm AS issuer
WORKDIR /src
COPY tools/web3id-issuer/Cargo.toml tools/web3id-issuer/Cargo.lock ./
COPY tools/web3id-issuer/src ./src
RUN cargo build --release --locked

FROM node:22-bookworm-slim
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY packages/core/package.json packages/core/
COPY services/attestor/package.json services/attestor/
COPY services/box-office/package.json services/box-office/
COPY services/draw/package.json services/draw/
COPY services/facilitator/package.json services/facilitator/
COPY agents/fan-agent/package.json agents/fan-agent/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile
COPY packages ./packages
COPY services ./services
COPY deployments ./deployments
COPY --from=issuer /src/target/release/web3id-issuer /usr/local/bin/web3id-issuer
ENV FAIRSEAT_ISSUER_CLI=/usr/local/bin/web3id-issuer FAIRSEAT_DATA=/data NODE_ENV=production
RUN mkdir -p /data && chown node:node /data
USER node
