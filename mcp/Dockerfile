# Build context is the repo ROOT (see docker-compose.mcp.yml), not ./mcp,
# because the connector depends on the sibling SDK via `file:../sdk`.
FROM node:22-slim
WORKDIR /app

# 1. Build the SDK first, with its own devDeps, so dist/ exists.
COPY tsconfig.base.json ./
COPY sdk/ ./sdk/
RUN cd sdk && npm install && npm run build

# 2. Install the connector. --install-links copies the built SDK into
#    node_modules so its lazy peer imports (ethers) resolve from this tree.
COPY mcp/package.json mcp/package-lock.json ./mcp/
RUN cd mcp && npm install --install-links --omit=dev --include=optional && npm install --no-save tsx
COPY mcp/ ./mcp/

WORKDIR /app/mcp
USER node
EXPOSE 3030
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD node -e "fetch('http://localhost:3030/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["npx", "tsx", "src/main.ts"]
