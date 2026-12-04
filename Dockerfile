# Container image for the stdio MCP entry point (bin/dsh-quest-mcp.mjs).
#
# The quest service is started automatically on the first tool call and keeps all of its state under
# /app/home, so the container needs no volumes and writes nothing outside its working directory.
# The handshake and tools/list need no service at all, which is what registry sandboxes exercise.
FROM node:22-bookworm-slim

WORKDIR /app

# Dependencies first so source edits do not invalidate this layer.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

COPY . .

# Run unprivileged; HOME and QUEST_HOME point inside the image so nothing is written to /root or /home.
RUN mkdir -p /app/home/.dsh/quests && chown -R node:node /app
USER node
ENV HOME=/app/home \
    QUEST_HOME=/app/home/.dsh/quests

CMD ["node", "bin/dsh-quest-mcp.mjs"]
