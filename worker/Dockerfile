# Stage 1: Build the Go worker binary
FROM golang:latest AS build

WORKDIR /app

COPY go.mod go.sum ./
RUN go mod download

COPY *.go ./

RUN CGO_ENABLED=1 GOOS=linux go build -o worker_bin .

# Stage 2: Runner image
FROM debian:bookworm-slim

# Install ffmpeg and ca-certificates
RUN apt-get update && apt-get install -y \
    ffmpeg \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy binary and YOLO ONNX detector assets
COPY --from=build /app/worker_bin ./worker_bin
COPY libonnxruntime.so ./libonnxruntime.so
COPY yolo11n.onnx ./yolo11n.onnx

EXPOSE 8081

CMD ["./worker_bin"]
