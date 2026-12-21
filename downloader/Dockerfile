# syntax=docker/dockerfile:1

FROM golang:1.27-alpine AS builder
WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY . .
ARG COMMIT=unknown
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w -X main.commit=${COMMIT}" -o /out/downloader ./cmd/downloader

FROM alpine:3.21

RUN apk add --no-cache ca-certificates tzdata \
  && addgroup -S downloader \
  && adduser -S -G downloader -h /data downloader \
  && mkdir -p /data/downloads /data/state \
  && chown -R downloader:downloader /data

COPY --from=builder /out/downloader /usr/local/bin/downloader

USER downloader
WORKDIR /data

ENV DOWNLOAD_DIR=/data/downloads \
  STATE_DIR=/data/state \
  AUTO_UPDATE=false

# Pure outbound worker: intentionally exposes no inbound HTTP ports.
ENTRYPOINT ["/usr/local/bin/downloader"]
