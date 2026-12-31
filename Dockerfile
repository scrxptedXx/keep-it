FROM node:26-alpine

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    KEEPIT_PORT=3456 \
    KEEPIT_DATA=/data/data.json

# The app has no dependencies, so no install step is needed.
COPY --chown=node:node package.json server.js ./
COPY --chown=node:node public ./public

# The data folder must be writable by the unprivileged node user.
RUN mkdir -p /data && chown node:node /data

USER node

VOLUME /data
EXPOSE 3456

CMD ["node", "server.js"]
