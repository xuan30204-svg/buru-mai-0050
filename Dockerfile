FROM node:22-slim

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY src ./src

# Populate frontend vendor assets directly from installed npm packages
RUN mkdir -p src/public/vendor \
  && cp node_modules/lightweight-charts/dist/lightweight-charts.standalone.production.js src/public/vendor/ \
  && cp node_modules/lucide/dist/umd/lucide.min.js src/public/vendor/ \
  && cp node_modules/papaparse/papaparse.min.js src/public/vendor/ \
  && cp node_modules/countup.js/dist/countUp.umd.js src/public/vendor/ \
  && cp node_modules/@formkit/auto-animate/index.mjs src/public/vendor/auto-animate.mjs

ENV PORT=3456
ENV DATA_DIR=/app/data
RUN mkdir -p /app/data/workspaces /app/data/backups

EXPOSE 3456
CMD ["node", "src/server.js"]
