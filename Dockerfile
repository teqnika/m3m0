FROM node:26-alpine
WORKDIR /app
COPY m3m0.html ./
COPY server/server.js server/common.js server/memos.js server/page.js server/client.js server/titles.js server/get.js server/summary.js server/mcp.js server/icon.png ./server/
RUN mkdir /data && chown node:node /data
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 M3M0_DATA=/data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --start-interval=1s CMD ["node", "-e", "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "server/server.js"]
