FROM python:3.10-slim

# Install ffmpeg, ca-certificates, and cleanup apt caches
RUN apt-get update && apt-get install -y \
    ffmpeg \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy python script, videos, and mediamtx binaries
COPY . .

# Ensure executable permissions
RUN chmod +x serve_feeds.py

# Expose MediaMTX ports:
# - 8554: RTSP stream port
# - 8889: WebRTC (if configured)
# - 1935: RTMP (if configured)
EXPOSE 8554

CMD ["python3", "serve_feeds.py"]
