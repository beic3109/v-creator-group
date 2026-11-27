FROM node:18-slim

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /usr/src/app

COPY package*.json ./
RUN npm install --omit=dev

COPY . .

RUN mkdir -p uploads public/videos && chown -R node:node /usr/src/app

USER node

EXPOSE 7860

CMD [ "node", "server.js" ]
