# 单容器多账号镜像：Node cockpit（serve-cockpit.mjs）+ Rust shell-host + 静态复用页面
# 构建上下文：仓库根目录（pocketcc/）；先在本地/CI 生成 shell-lab/build 产物：
#   node shell-lab/rust/build-boot.mjs && node shell-lab/scripts/build-all.mjs
# 构建：docker build -f shell-lab/deploy/Dockerfile -t pocketcc-shell:dev .
# 说明：Rust 构建阶段需要能下载到 Linux x86_64 的 v8 预编译静态库（v8 crate 会从 GitHub Releases 拉取；
#       国内网络可配置 RUSTY_V8_MIRROR / cargo 镜像）。
FROM rust:1.85-bookworm AS rust-build
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl pkg-config libclang-dev && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY shell-lab/rust/ ./rust/
RUN cd rust && cargo build --release

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json /app/package.json
COPY extension/src/ /app/extension/src/
COPY shell-lab/scripts/ /app/shell-lab/scripts/
COPY shell-lab/web/ /app/shell-lab/web/
COPY shell-lab/build/ /app/shell-lab/build/
COPY shell-lab/cache/ /app/shell-lab/cache/
COPY --from=rust-build /src/rust/target/release/shell-host /app/shell-lab/rust/target/release/shell-host
RUN chmod +x /app/shell-lab/rust/target/release/shell-host \
    && mkdir -p /app/shell-lab/rust/tmp /app/shell-lab/updates /app/shell-lab/accounts
ENV PCC_CHANNEL=release
VOLUME ["/app/shell-lab/accounts", "/app/shell-lab/cache", "/app/shell-lab/updates"]
EXPOSE 8790
WORKDIR /app/shell-lab
ENTRYPOINT ["node", "scripts/serve-cockpit.mjs"]
CMD ["--host", "0.0.0.0", "--port", "8790", "--accounts-dir", "/app/shell-lab/accounts", "--rust-bin", "/app/shell-lab/rust/target/release/shell-host", "--instance-base-port", "8800"]
