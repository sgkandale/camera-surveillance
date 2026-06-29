# AI-Powered Real-Time Camera Surveillance System

A high-performance, low-latency camera surveillance platform with live WebRTC video streaming, real-time object detection (YOLOv11-nano), and an instant alerting system.

---

## Key Features

- **Low-Latency WebRTC Streaming**: Direct stream delivery to the browser using WebRTC peer connections negotiated via Hono/Bun signaling.
- **On-the-Fly Object Detection**: AI surveillance worker using Go, ONNX Runtime, and YOLOv11-nano to detect persons in RTSP streams.
- **WebSocket Alert Pipeline**: Live alert counters on the dashboard that increment instantly when a person is detected in a camera's feed.
- **Batch database write**: Redis-buffered queue (`alerts:queue`) designed to ingest bursts of detection events and bulk-write them to PostgreSQL.
- **Dockerized Architecture**: Simplified, containerized deployment for the entire microservices stack.

---

## High-Level Design

```mermaid
graph TD
    %% Clients
    Browser[React Frontend]

    %% Main Services
    Backend[Hono / Bun Backend]
    Worker[Go Surveillance Worker]

    %% Databases
    DB[(PostgreSQL)]
    Redis[(Redis Key-Value & Pub/Sub)]

    %% Connections
    Browser -- 1. Authenticates & Fetches Cameras --> Backend
    Browser -- 2. WebRTC Peer Connection --> Worker
    Browser -- 3. Live Alert WebSockets --> Backend

    Backend -- 4. Signal Negotiation --> Worker
    Worker -- 5. Publishes Live Alert Event --> Redis
    Worker -- 6. Queues Alert for Storage --> Redis

    Backend -- 7. Subscribes to Alerts Pub/Sub --> Redis
    Backend -- 8. Polls alerts:queue & Writes Batches --> DB
```

### Components

1. **Frontend**: A React SPA styled with Material UI (MUI v6). Handles user authentication, WebSockets connection management, WebRTC peer connection creation, and alert display.
2. **Backend**: A Hono server running on Bun. Handles user login/registration, camera configuration storage, WebRTC signaling proxying, and houses the WebSocket server and database batch writer.
3. **Go Worker**: A multi-threaded Go service that decodes RTSP video streams using FFmpeg, feeds frames to a YOLOv11-nano detector via the ONNX Runtime C API, handles WebRTC peer connections (via Pion), and publishes detection alerts to Redis.
4. **Redis**: Serves as the central message bus:
   - **Signaling Routing**: Stores active stream hashes to coordinate connections.
   - **Pub/Sub**: Distributes live alerts from the Go worker to Hono WebSocket clients.
   - **Queuing Buffer**: Temporarily buffers alerts in `alerts:queue` for asynchronous batch inserts.
5. **PostgreSQL**: Stores persistence data including users, cameras, and alert logs.

---

## Low-Level Design

### 1. Alerting Pipeline

```
[Go Worker]
  │ (Frame Decoded & YOLO Detection Fired)
  ▼
[Redis Pub/Sub & Queue]
  ├── Publish: "camera:alerts:<cam_id>" ──► [Hono WS Multiplexer] ──► [Browser WebSocket]
  └── LPush: "alerts:queue" ──► [Hono Batch Writer] ──► (Bulk Insert) ──► [PostgreSQL]
```

- **Hono WebSocket Broker**: To eliminate DNS resolution bottlenecks and connection exhaustion under load, Hono implements a global **Pub/Sub Multiplexer**. It maintains a single active Redis connection and routes alerts dynamically to sets of client WebSockets matching active camera IDs.
- **Asynchronous Batch Writer**: Instead of executing an INSERT statement for every single frame detection, the backend runs a background polling loop that pulls alerts from Redis using `BLPOP` in batches of up to 100, checking database constraints before performing bulk copy inserts to PostgreSQL.

### 2. Stream Decoding & Detection

- The Go worker launches an `ffmpeg` subprocess to decode RTSP streams into raw `rgb24` frames resized to `320x320` pixels.
- The worker feeds these frames to a local ONNX Runtime session loaded with `yolo11n.onnx`. If the confidence score for a `person` class exceeds the threshold, an alert is queued.

### 3. Choice of ONNX Runtime (`libonnxruntime.so`) & YOLOv11-nano (`yolo11n.onnx`)

- **Native Inference Speed**: ONNX Runtime is a highly optimized C++ inference engine. By linking directly to `libonnxruntime.so` using Go bindings, we bypass high-level scripting runtime overhead to perform real-time frame analysis with native CPU/GPU execution speeds.
- **Ultra-lightweight Model (YOLOv11-nano)**: At only ~11MB and 2.6M parameters, `yolo11n.onnx` is optimized for high-speed edge computing and CPU-only environments. It achieves excellent latency-to-accuracy ratios, enabling smooth 30+ FPS person detection on standard server hardware without requiring expensive dedicated GPUs.
- **No Python Dependency**: Deploying ONNX Runtime in Go avoids having to run a bulky Python service (e.g. PyTorch, CUDA Toolkit, OpenCV-Python). This reduces the final Go worker Docker image size to a fraction of a typical machine learning environment, and significantly lowers memory overhead.
- **Portability**: The ONNX open format allows running the same model across different architectures (x86_64, ARM) and runtimes seamlessly without rewriting inference logic.

---

## Direct Deployment (Local Host)

### Prerequisites

- [Go 1.25+](https://go.dev/)
- [Bun 1.0+](https://bun.sh/)
- [Node.js 20+](https://nodejs.org/)
- FFmpeg installed on host
- Postgres & Redis instances running and reachable

### Step 1: Database Setup

Execute the backend schema initialization queries on your PostgreSQL database. The tables `rtcs_users`, `rtcs_cameras`, and `rtcs_alerts` must exist.

### Step 2: Backend Setup

1. Navigate to `backend/` and install dependencies:
   ```bash
   cd backend
   bun install
   ```
2. Configure environment variables in a `.env` file or export them directly:
   ```env
   DATABASE_URL=postgresql://<user>:<password>@<host>:<port>/<db>?sslmode=require
   REDIS_URL=redis://<user>:<password>@<host>:<port>
   JWT_SECRET=super-secret-key
   ```
3. Run the development server:
   ```bash
   bun run --hot src/index.ts
   ```

### Step 3: Worker Setup

1. Navigate to `worker/` and compile the binary:
   ```bash
   cd worker
   go build -o worker_bin .
   ```
2. Export config variables:
   ```env
   export WORKER_ADDRESS="http://localhost:8081"
   export REDIS_URL="redis://<user>:<password>@<host>:<port>"
   ```
3. Run the worker binary (ensure `libonnxruntime.so` and `yolo11n.onnx` are in the folder):
   ```bash
   ./worker_bin
   ```

### Step 4: Frontend Setup

1. Navigate to `frontend/` and install packages:
   ```bash
   cd frontend
   npm install
   ```
2. Configure environment variables (Vite looks for `.env` or build environment):
   ```env
   VITE_BACKEND_URL=http://localhost:3000
   ```
3. Run the development server:
   ```bash
   npm run dev
   ```

---

## Dockerized Deployment

Docker Compose builds the images and sets up container-to-container networking seamlessly.

### Step 1: Configuration

The `docker-compose.yml` configures:

- Local PostgreSQL (`db`) bound to port `5432` on host.
- Local Redis (`redis`) bound to port `6379` on host.
- Video Feed Simulator (`feed`) serving MediaMTX RTSP streams on port `8554`.
- Backend, Go Worker, and Nginx-served Frontend.

### Step 2: Build & Start

1. Run the build command to compile components inside their respective containers:
   ```bash
   docker compose build
   ```
2. Start the services in detached mode:
   ```bash
   docker compose up -d
   ```
3. Monitor logs to verify database creation and connection handshakes:
   ```bash
   docker compose logs -f
   ```

Open `http://localhost` in your browser to access the application.

### Step 3: Configure Simulated Cameras in Web UI

To link the simulated video feeds to the surveillance dashboard, register new cameras in the settings menu using these internal network URLs (so the worker container can resolve and fetch the streams):

- **Simulated Camera 1**: `rtsp://feed:8554/feed1`
- **Simulated Camera 2**: `rtsp://feed:8554/feed2`
- **Simulated Camera 3**: `rtsp://feed:8554/feed3`

> [!NOTE]
> The video clips (`feed_1.mp4`, `feed_2.mp4`, and `feed_3.mp4`) used to simulate RTSP camera streams are downloaded from royalty-free footage platforms and do not violate any copyright, licensing, or terms of use agreements.

---

## License

This project is licensed under the MIT License.

```
MIT License

Copyright (c) 2026 Shantanu

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
