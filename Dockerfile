FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY src ./src
ENV NODE_ENV=production \
    IMPORT_DIR=/import \
    DATA_DIR=/data \
    TZ=America/Toronto
# 568 = utilisateur « apps » de TrueNAS SCALE
USER 568:568
CMD ["node", "src/index.js"]
