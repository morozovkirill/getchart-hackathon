FROM node:24-slim
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY api.js ./
EXPOSE 8080
CMD ["node", "api.js"]