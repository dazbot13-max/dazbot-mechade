FROM node:20-alpine

# Use an unprivileged user for security
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

# Create app directory
WORKDIR /app

# Install dependencies based on package.json
# Le QR code est généré en pur JS via la lib `qrcode` (npm) — pas besoin du
# binaire système `qrencode` dans l'image.
COPY package*.json ./
RUN npm install --production

# Bundle app source
COPY . .

# Change ownership of the app directory to the new user
RUN chown -R appuser:appgroup /app

USER appuser

# Run the bot
CMD ["node", "index.js"]
