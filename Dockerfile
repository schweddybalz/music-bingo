FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY server.js spotify.js songs.txt ./
COPY public ./public
ENV PORT=8086 DATA_DIR=/data
EXPOSE 8086
CMD ["node", "server.js"]
