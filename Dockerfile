FROM node:20-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY *.js ./src/
ENV PORT=8080
ENV TZ=Asia/Ho_Chi_Minh
EXPOSE 8080
CMD ["node", "src/server.js"]
