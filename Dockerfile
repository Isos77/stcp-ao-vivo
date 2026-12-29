FROM --platform=$BUILDPLATFORM node:24-alpine AS data
WORKDIR /app
COPY package.json ./
COPY scripts scripts
RUN mkdir public && node scripts/build-data.js

FROM node:24-alpine
WORKDIR /app
COPY package.json server.js ./
COPY scripts scripts
COPY public public
COPY --from=data /app/public/data.json public/data.json
ENV HOST=0.0.0.0 PORT=5178 REFRESH_HOURS=24
USER node
EXPOSE 5178
CMD ["node", "server.js"]
