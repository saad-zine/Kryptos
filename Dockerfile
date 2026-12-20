FROM node:22-alpine

WORKDIR /app

COPY web/package.json web/package-lock.json ./
RUN npm ci --include=dev

COPY web/ ./

RUN npm run build

EXPOSE 3000

CMD ["npm", "run", "preview", "--", "--host", "0.0.0.0", "--port", "3000"]
