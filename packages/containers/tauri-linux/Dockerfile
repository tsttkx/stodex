ARG REGISTRY=ghcr.io/anomalyco
ARG TAG=24.04
FROM ${REGISTRY}/build/rust:${TAG}

ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    libappindicator3-dev \
    libwebkit2gtk-4.1-dev \
    librsvg2-dev \
    patchelf \
  && rm -rf /var/lib/apt/lists/*
