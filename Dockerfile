# The image Temps runs this plugin as. `temps plugin add --build` builds it
# from this directory; the publish workflow builds it for a release.
FROM oven/bun:1.4.2
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY . .
# Reports are kept in /data. Mount the service's volume there to keep them
# across deployments.
RUN mkdir -p /data && chown bun:bun /data
USER bun
EXPOSE 8080
CMD ["bun", "run", "src/index.ts"]
