# Harness cloud worker: takes `where: cloud` (and `any`) jobs from the shared queue, runs them, uploads the outputs.
# Tools (ffmpeg, Chrome libraries, Noto fonts, Node 22) come from video-platform's own worker image, built from vp's
# worker/Dockerfile at the pinned ref (docs/cloud.md), so nothing of vp is copied here.
ARG BASE=vp-worker:a1c730d
FROM ${BASE}
WORKDIR /harness
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY cli ./cli
COPY src ./src
COPY docker/worker.mjs ./docker/worker.mjs
ENV HARNESS_CHANNEL=/work/channel
ENTRYPOINT ["node", "/harness/docker/worker.mjs"]
