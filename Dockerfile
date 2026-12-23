FROM node:22-alpine
ENV NODE_ENV=production PORT=3000 DATA_FILE=/data/data.json
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && mkdir -p /data && chown -R node:node /app /data
COPY --chown=node:node server.js ./server.js
COPY --chown=node:node public ./public
USER node
EXPOSE 3000
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node","server.js"]
