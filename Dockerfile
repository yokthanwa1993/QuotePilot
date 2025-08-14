FROM node:20-bullseye-slim

WORKDIR /usr/src/app

ENV NODE_ENV=production

# Install dependencies
COPY package*.json ./
RUN npm ci --omit=dev

# Copy source
COPY src ./src
COPY public ./public

EXPOSE 3000

CMD ["npm", "start"]


