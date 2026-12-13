# Isolated browser for CakeAgent: agent-browser + Debian Chromium.
# Runs rootless under Podman with a read-only root, no capabilities and no
# volumes. Downloads stay inside the container's tmpfs and vanish with it.
FROM docker.io/library/node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-color-emoji ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g agent-browser@0.45.0 && npm cache clean --force
RUN useradd -m -u 1001 browser
USER browser
WORKDIR /home/browser
ENV AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium \
    AGENT_BROWSER_NO_VERSION_CHECK=1 \
    AGENT_BROWSER_NO_WEBMCP=1
CMD ["sleep", "infinity"]
