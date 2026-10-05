ARG REGISTRY=ghcr.io/anomalyco
ARG TAG=24.04
FROM ${REGISTRY}/build/bun-node:${TAG}

ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    docker.io \
    pacman-package-manager \
  && rm -rf /var/lib/apt/lists/*
