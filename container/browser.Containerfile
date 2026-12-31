# Isolated browser for CakeAgent: agent-browser + Debian's Chromium
# headless shell (the same engine without the window parts: about 40% less memory).
# Runs rootless under Podman with a read-only root, no capabilities and no
# volumes. Files stay in its tmpfs and vanish with it; browser.ts copies out only
# checked screenshots and PDFs.
# All browser traffic goes through egress-proxy.mjs, which refuses the home
# network, the host and other private ranges.
FROM docker.io/library/node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium-headless-shell fonts-liberation fonts-noto-color-emoji ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g agent-browser@0.45.1 && npm cache clean --force
RUN useradd -m -u 1001 browser
COPY egress-proxy.mjs /opt/egress/proxy.mjs
# Bump with every change here; browser.ts refuses older images.
LABEL cakeagent.browser.version="5"
USER browser
WORKDIR /home/browser
ENV AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium-headless-shell \
    AGENT_BROWSER_NO_VERSION_CHECK=1 \
    AGENT_BROWSER_NO_WEBMCP=1
CMD ["node", "/opt/egress/proxy.mjs"]
