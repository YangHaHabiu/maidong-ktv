FROM node:22-alpine

WORKDIR /app
RUN apk add --no-cache ffmpeg && mkdir -p /data && chown node:node /data
COPY server.js library.js playback.js pinyin_chars.json ./
COPY public/ ./public/

ENV PORT=8090 DATA_DIR=/data NODE_ENV=production
USER node
EXPOSE 8090
VOLUME ["/data"]
CMD ["node", "server.js"]
