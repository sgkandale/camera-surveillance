import { Hono } from 'hono';
import { sign, verify, jwt } from 'hono/jwt';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { upgradeWebSocket, websocket } from 'hono/bun';
import postgres from 'postgres';
import Redis from 'ioredis';
import { createHash } from 'crypto';

const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/postgres';
const JWT_SECRET = process.env.JWT_SECRET || 'super-secret-key';
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';

const sql = postgres(DATABASE_URL, {
  max: 10,
});

const redis = new Redis(REDIS_URL);

async function initDatabase() {
  await sql`
      CREATE TABLE IF NOT EXISTS rtcs_users (
          id SERIAL PRIMARY KEY,
          username VARCHAR(255) UNIQUE NOT NULL,
          password_hash VARCHAR(255) NOT NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      )
    `;
  await sql`
      CREATE TABLE IF NOT EXISTS rtcs_cameras (
          id SERIAL PRIMARY KEY,
          name VARCHAR(255) NOT NULL,
          rtsp_url TEXT NOT NULL,
          location VARCHAR(255),
          enabled BOOLEAN DEFAULT TRUE,
          user_id INT REFERENCES rtcs_users(id) ON DELETE CASCADE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      )
    `;
  await sql`
      CREATE INDEX IF NOT EXISTS idx_cameras_user_id ON rtcs_cameras(user_id)
    `;
  await sql`
      CREATE TABLE IF NOT EXISTS rtcs_alerts (
          id SERIAL PRIMARY KEY,
          camera_id INT REFERENCES rtcs_cameras(id) ON DELETE CASCADE,
          status VARCHAR(255) NOT NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      )
    `;
  await sql`
      CREATE INDEX IF NOT EXISTS idx_alerts_camera_id ON rtcs_alerts(camera_id)
    `;
}

async function startAlertBatchLoop() {
  const batchRedis = new Redis(REDIS_URL);

  while (true) {
    const result = await batchRedis.blpop('alerts:queue', 10);
    if (result) {
      const [_, alertPayloadStr] = result;
      const alert = JSON.parse(alertPayloadStr);

      const alertsBatch = [alert];
      const startTime = Date.now();

      while (alertsBatch.length < 100 && Date.now() - startTime < 100) {
        const next = await batchRedis.rpop('alerts:queue');
        if (!next) break;
        alertsBatch.push(JSON.parse(next));
      }

      const mappedBatch = alertsBatch.map((a) => ({
        camera_id: a.camera_id,
        status: a.status,
        created_at: new Date(a.created_at),
      }));

      const dbResult = await sql`
            INSERT INTO rtcs_alerts ${sql(
        mappedBatch,
        'camera_id',
        'status',
        'created_at'
      )}
        RETURNING id::text AS id
      `;
    }
  }
}

initDatabase();
startAlertBatchLoop();

const app = new Hono();

app.use('*', async (c, next) => {
  if (c.req.path.endsWith('/alerts/ws')) {
    return await next();
  }
  const handler = cors();
  return handler(c, next);
});
app.use('*', logger());

app.use('/api/*', async (c, next) => {
  if (c.req.method === 'OPTIONS' || c.req.path.endsWith('/alerts/ws')) {
    return await next();
  }
  const handler = jwt({ secret: JWT_SECRET, alg: 'HS256' });
  return handler(c, next);
});

app.post('/register', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { username, password } = body;

  if (!username || typeof username !== 'string' || username.trim().length < 3 || username.trim().length > 50) {
    return c.json({ error: 'username error' }, 400);
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(username)) {
    return c.json({ error: 'username error' }, 400);
  }
  if (!password || typeof password !== 'string' || password.length < 6 || password.length > 64) {
    return c.json({ error: 'password error' }, 400);
  }

  try {
    const passwordHash = await Bun.password.hash(password);

    const [user] = await sql`
      INSERT INTO rtcs_users (username, password_hash)
      VALUES (${username.trim()}, ${passwordHash})
      RETURNING id::text AS id, username
    `;

    const token = await sign({
      sub: user.id,
      username: user.username,
      exp: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
    }, JWT_SECRET);

    return c.json({
      token,
      user: {
        id: user.id,
        username: user.username,
      },
    }, 201);
  } catch (err: any) {
    if (err.code === '23505') {
      return c.json({ error: 'username is already taken' }, 409);
    }
    return c.json({ error: 'internal server error' }, 500);
  }
});

app.post('/login', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { username, password } = body;

  if (!username || typeof username !== 'string') {
    return c.json({ error: 'username error' }, 400);
  }
  if (!password || typeof password !== 'string') {
    return c.json({ error: 'password error' }, 400);
  }

  try {
    const [user] = await sql`
      SELECT id::text AS id, username, password_hash FROM rtcs_users
      WHERE username = ${username.trim()}
    `;

    if (!user) {
      return c.json({ error: 'invalid username or password' }, 401);
    }

    const passwordMatch = await Bun.password.verify(password, user.password_hash);
    if (!passwordMatch) {
      return c.json({ error: 'invalid username or password' }, 401);
    }

    const token = await sign({
      sub: user.id,
      username: user.username,
      exp: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
    }, JWT_SECRET);

    return c.json({
      token,
      user: {
        id: user.id,
        username: user.username,
      },
    });
  } catch (err) {
    return c.json({ error: 'internal server error' }, 500);
  }
});

app.post('/api/cameras', async (c) => {
  const payload = c.get('jwtPayload') as any;
  const userId = payload.sub;

  const body = await c.req.json().catch(() => ({}));
  const { name, rtsp_url, location, enabled } = body;

  if (!name || typeof name !== 'string' || name.trim() === '') {
    return c.json({ error: 'Camera name is required' }, 400);
  }
  if (!rtsp_url || typeof rtsp_url !== 'string' || rtsp_url.trim() === '') {
    return c.json({ error: 'RTSP URL is required' }, 400);
  }
  if (!/^rtsps?:\/\//i.test(rtsp_url)) {
    return c.json({ error: 'Invalid RTSP URL. Must start with rtsp:// or rtsps://' }, 400);
  }

  try {
    const [camera] = await sql`
      INSERT INTO rtcs_cameras (name, rtsp_url, location, enabled, user_id)
      VALUES (${name.trim()}, ${rtsp_url.trim()}, ${location ? location.trim() : null}, ${enabled !== false}, ${userId})
      RETURNING id::text AS id, name, rtsp_url, location, enabled, created_at, updated_at
    `;
    return c.json(camera, 201);
  } catch (err) {
    return c.json({ error: 'internal server error' }, 500);
  }
});

app.get('/api/cameras', async (c) => {
  const payload = c.get('jwtPayload') as any;
  const userId = payload.sub;

  try {
    const cameras = await sql`
      SELECT c.id::text AS id, c.name, c.rtsp_url, c.location, c.enabled, c.created_at, c.updated_at,
             COALESCE(COUNT(a.id), 0)::int AS alert_count_1h
      FROM rtcs_cameras c
      LEFT JOIN rtcs_alerts a ON a.camera_id = c.id AND a.created_at >= NOW() - INTERVAL '1 hour'
      WHERE c.user_id = ${userId}
      GROUP BY c.id, c.name, c.rtsp_url, c.location, c.enabled, c.created_at, c.updated_at
      ORDER BY c.created_at DESC
    `;
    return c.json(cameras);
  } catch (err) {
    return c.json({ error: 'internal server error' }, 500);
  }
});

app.put('/api/cameras/:id', async (c) => {
  const payload = c.get('jwtPayload') as any;
  const userId = payload.sub;
  const cameraId = c.req.param('id');

  const body = await c.req.json().catch(() => ({}));
  const { name, rtsp_url, location, enabled } = body;

  if (name !== undefined && (typeof name !== 'string' || name.trim() === '')) {
    return c.json({ error: 'Camera name cannot be empty' }, 400);
  }
  if (rtsp_url !== undefined) {
    if (typeof rtsp_url !== 'string' || rtsp_url.trim() === '') {
      return c.json({ error: 'RTSP URL cannot be empty' }, 400);
    }
    if (!/^rtsps?:\/\//i.test(rtsp_url)) {
      return c.json({ error: 'Invalid RTSP URL. Must start with rtsp:// or rtsps://' }, 400);
    }
  }
  if (location !== undefined && typeof location !== 'string') {
    return c.json({ error: 'Location must be a string' }, 400);
  }
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    return c.json({ error: 'Enabled must be a boolean' }, 400);
  }

  try {
    const [existing] = await sql`
      SELECT id::text AS id, name, rtsp_url, location, enabled FROM rtcs_cameras
      WHERE id = ${cameraId} AND user_id = ${userId}
    `;

    if (!existing) {
      return c.json({ error: 'Camera not found or access denied' }, 404);
    }

    const updatedName = name !== undefined ? name.trim() : existing.name;
    const updatedRtsp = rtsp_url !== undefined ? rtsp_url.trim() : existing.rtsp_url;
    const updatedLoc = location !== undefined ? (location.trim() === '' ? null : location.trim()) : existing.location;
    const updatedEnabled = enabled !== undefined ? enabled : existing.enabled;

    const [camera] = await sql`
      UPDATE rtcs_cameras
      SET name = ${updatedName}, rtsp_url = ${updatedRtsp}, location = ${updatedLoc}, enabled = ${updatedEnabled}, updated_at = CURRENT_TIMESTAMP
      WHERE id = ${cameraId} AND user_id = ${userId}
      RETURNING id::text AS id, name, rtsp_url, location, enabled, created_at, updated_at
    `;

    return c.json(camera);
  } catch (err) {
    return c.json({ error: 'internal server error' }, 500);
  }
});

app.delete('/api/cameras/:id', async (c) => {
  const payload = c.get('jwtPayload') as any;
  const userId = payload.sub;
  const cameraId = c.req.param('id');

  try {
    const [deleted] = await sql`
      DELETE FROM rtcs_cameras
      WHERE id = ${cameraId} AND user_id = ${userId}
      RETURNING id::text AS id
    `;

    if (!deleted) {
      return c.json({ error: 'Camera not found or access denied' }, 404);
    }

    return c.json({ message: 'Camera deleted successfully' });
  } catch (err) {
    return c.json({ error: 'internal server error' }, 500);
  }
});

app.get('/api/cameras/:id/alerts', async (c) => {
  const payload = c.get('jwtPayload') as any;
  const userId = payload.sub;
  const cameraId = c.req.param('id');

  const query = c.req.query();
  const page = Math.max(1, parseInt(query.page || '1', 10));
  const limit = Math.max(1, Math.min(100, parseInt(query.limit || '10', 10)));
  const offset = (page - 1) * limit;

  const startTime = query.start_time;
  const endTime = query.end_time;

  const [camera] = await sql`
    SELECT id::text AS id FROM rtcs_cameras WHERE id = ${cameraId} AND user_id = ${userId}
  `;
  if (!camera) {
    return c.json({ error: 'Camera not found or access denied' }, 404);
  }

  try {
    let alerts;
    let totalCountResult;

    if (startTime && endTime) {
      alerts = await sql`
        SELECT id::text AS id, camera_id::text AS camera_id, status, created_at
        FROM rtcs_alerts
        WHERE camera_id = ${cameraId} AND created_at >= ${startTime} AND created_at <= ${endTime}
        ORDER BY created_at DESC
        LIMIT ${limit} OFFSET ${offset}
      `;
      [totalCountResult] = await sql`
        SELECT COUNT(id)::int AS count FROM rtcs_alerts
        WHERE camera_id = ${cameraId} AND created_at >= ${startTime} AND created_at <= ${endTime}
      `;
    } else if (startTime) {
      alerts = await sql`
        SELECT id::text AS id, camera_id::text AS camera_id, status, created_at
        FROM rtcs_alerts
        WHERE camera_id = ${cameraId} AND created_at >= ${startTime}
        ORDER BY created_at DESC
        LIMIT ${limit} OFFSET ${offset}
      `;
      [totalCountResult] = await sql`
        SELECT COUNT(id)::int AS count FROM rtcs_alerts
        WHERE camera_id = ${cameraId} AND created_at >= ${startTime}
      `;
    } else if (endTime) {
      alerts = await sql`
        SELECT id::text AS id, camera_id::text AS camera_id, status, created_at
        FROM rtcs_alerts
        WHERE camera_id = ${cameraId} AND created_at <= ${endTime}
        ORDER BY created_at DESC
        LIMIT ${limit} OFFSET ${offset}
      `;
      [totalCountResult] = await sql`
        SELECT COUNT(id)::int AS count FROM rtcs_alerts
        WHERE camera_id = ${cameraId} AND created_at <= ${endTime}
      `;
    } else {
      alerts = await sql`
        SELECT id::text AS id, camera_id::text AS camera_id, status, created_at
        FROM rtcs_alerts
        WHERE camera_id = ${cameraId}
        ORDER BY created_at DESC
        LIMIT ${limit} OFFSET ${offset}
      `;
      [totalCountResult] = await sql`
        SELECT COUNT(id)::int AS count FROM rtcs_alerts
        WHERE camera_id = ${cameraId}
      `;
    }

    const total = totalCountResult ? totalCountResult.count : 0;
    const totalPages = Math.ceil(total / limit);

    return c.json({
      alerts,
      pagination: {
        page,
        limit,
        total,
        total_pages: totalPages,
      }
    });
  } catch (err) {
    return c.json({ error: 'internal server error' }, 500);
  }
});

app.post('/api/cameras/:id/signal', async (c) => {
  const payload = c.get('jwtPayload') as any;
  const userId = payload.sub;
  const cameraId = c.req.param('id');

  const body = await c.req.json().catch(() => ({}));
  const { sdp_offer } = body;

  if (!sdp_offer || typeof sdp_offer !== 'string') {
    return c.json({ error: 'sdp_offer is required' }, 400);
  }

  let camera;
  try {
    const [result] = await sql`
      SELECT id::text AS id, rtsp_url FROM rtcs_cameras
      WHERE id = ${cameraId} AND user_id = ${userId}
    `;
    camera = result;
  } catch (err) {
    return c.json({ error: 'Internal server error' }, 500);
  }

  if (!camera) {
    return c.json({ error: 'Camera not found or access denied' }, 404);
  }

  const streamHash = createHash('sha256').update(camera.rtsp_url).digest('hex');
  const lockKey = `camera:lock:${streamHash}`;
  const routingKey = `camera:routing:${streamHash}`;

  const lockAcquired = await redis.set(lockKey, 'locked', 'EX', 30, 'NX');
  let workerAddress = null;

  if (!lockAcquired) {
    const startTime = Date.now();
    while (Date.now() - startTime < 30000) {
      workerAddress = await redis.get(routingKey);
      if (workerAddress) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    if (!workerAddress) {
      return c.json({ error: 'Gateway timeout waiting for worker subscription' }, 504);
    }
  } else {
    workerAddress = await redis.get(routingKey);
    if (!workerAddress) {
      workerAddress = await redis.get('worker:address');
      if (!workerAddress) {
        await redis.del(lockKey);
        return c.json({ error: 'No active streaming workers found' }, 503);
      }
    }
  }

  try {
    const response = await fetch(`${workerAddress}/negotiate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        camera_id: String(camera.id),
        rtsp_url: camera.rtsp_url,
        stream_hash: streamHash,
        sdp_offer,
      }),
    });

    const responseText = await response.text();
    let data: any = {};
    try {
      data = JSON.parse(responseText);
    } catch (e) {
      data = { error: responseText };
    }

    if (lockAcquired) {
      await redis.del(lockKey);
    }

    if (!response.ok) {
      return c.json({ error: data.error || 'Failed to negotiate stream with worker' }, response.status as any);
    }

    return c.json({ sdp_answer: data.sdp_answer });
  } catch (err: any) {
    if (lockAcquired) {
      await redis.del(lockKey);
    }
    return c.json({ error: 'Worker communication failed: ' + err.message }, 500);
  }
});

const wsClients = new Map<string, Set<any>>();
let globalSubRedis: Redis | null = null;

function getGlobalSubRedis(): Redis {
  if (!globalSubRedis) {
    globalSubRedis = new Redis(REDIS_URL);
    globalSubRedis.on('message', (channel, message) => {
      const cameraId = channel.replace('camera:alerts:', '');
      const clients = wsClients.get(cameraId);
      if (clients) {
        for (const wsClient of clients) {
          wsClient.send(message);
        }
      }
    });
  }
  return globalSubRedis;
}

app.get(
  '/api/cameras/:id/alerts/ws',
  upgradeWebSocket((c) => {
    const cameraId = c.req.param('id')!;
    return {
      onOpen: async (event, ws) => {
        const token = c.req.query('token');
        if (!token) {
          ws.close(4001, 'missing token');
          return;
        }

        const decoded = await verify(token, JWT_SECRET, 'HS256').catch((jwtErr: any) => {
          return null;
        });
        if (!decoded) {
          ws.close(4001, 'invalid token');
          return;
        }

        const userId = decoded.sub as string;

        const [camera] = await sql`SELECT id::text AS id FROM rtcs_cameras WHERE id = ${cameraId} AND user_id = ${userId}`;
        if (!camera) {
          ws.close(4004, 'camera not found');
          return;
        }

        if (!wsClients.has(cameraId)) {
          wsClients.set(cameraId, new Set());
        }
        wsClients.get(cameraId)!.add(ws);

        const subClient = getGlobalSubRedis();
        const channel = `camera:alerts:${cameraId}`;
        await subClient.subscribe(channel);
      },
      onClose: async (event, ws) => {
        const clients = wsClients.get(cameraId);
        if (clients) {
          clients.delete(ws);
          if (clients.size === 0) {
            wsClients.delete(cameraId);
            if (globalSubRedis) {
              const channel = `camera:alerts:${cameraId}`;
              await globalSubRedis.unsubscribe(channel);
            }
          }
        }
      },
    };
  })
);

export default {
  port: 3000,
  fetch(req: Request, server: any) {
    return app.fetch(req, { server }, server);
  },
  websocket,
};
