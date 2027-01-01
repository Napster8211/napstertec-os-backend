const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const cors = require('cors');
const {
  STATIC_ALLOWED_ORIGINS,
  CORS_ORIGIN_DENIED,
  buildAllowedOrigins,
  createOriginChecker
} = require('../lib/cors');

function createTestApp(frontendOrigin) {
  const app = express();
  app.use(cors({ origin: createOriginChecker(frontendOrigin) }));
  app.use((err, req, res, next) => {
    if (err && (err.code === 'CORS_ORIGIN_DENIED' || err.message === CORS_ORIGIN_DENIED)) {
      return res.status(403).json({ error: 'Origin not allowed by CORS.' });
    }
    return next(err);
  });
  app.get('/api/public/team', (req, res) => res.json({ ok: true }));
  app.post('/api/auth/login', (req, res) => res.json({ ok: true }));
  return app;
}

async function withServer(frontendOrigin, fn) {
  const server = await new Promise(resolve => {
    const listener = createTestApp(frontendOrigin).listen(0, '127.0.0.1', () => resolve(listener));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('allowlist keeps existing origins and adds both napstertec.com hosts', () => {
  const origins = buildAllowedOrigins('');
  for (const origin of [
    'https://napstertecgroup.vercel.app',
    'https://www.napstertec.com',
    'https://napstertec.com',
    'http://localhost:3000',
    'http://127.0.0.1:3000'
  ]) {
    assert.ok(origins.has(origin), `missing origin: ${origin}`);
  }
  assert.ok(!STATIC_ALLOWED_ORIGINS.some(origin => origin.includes('*')));
});

test('FRONTEND_ORIGIN adds comma separated origins', () => {
  const origins = buildAllowedOrigins(' https://a.example , https://b.example ');
  assert.ok(origins.has('https://a.example'));
  assert.ok(origins.has('https://b.example'));
});

test('allowed origins pass for GET and OPTIONS preflight', async () => {
  await withServer('', async base => {
    for (const origin of ['https://www.napstertec.com', 'https://napstertec.com', 'https://napstertecgroup.vercel.app']) {
      const get = await fetch(`${base}/api/public/team`, { headers: { Origin: origin } });
      assert.equal(get.status, 200, `GET failed for ${origin}`);
      assert.equal(get.headers.get('access-control-allow-origin'), origin);

      const preflight = await fetch(`${base}/api/auth/login`, {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type'
        }
      });
      assert.equal(preflight.status, 204, `OPTIONS failed for ${origin}`);
      assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
    }
  });
});

test('requests without an Origin still pass', async () => {
  await withServer('', async base => {
    const res = await fetch(`${base}/api/public/team`);
    assert.equal(res.status, 200);
  });
});

test('unknown origins get a JSON 403 instead of an HTML 500', async () => {
  await withServer('', async base => {
    const get = await fetch(`${base}/api/public/team`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(get.status, 403);
    assert.match(get.headers.get('content-type'), /application\/json/);
    assert.deepEqual(await get.json(), { error: 'Origin not allowed by CORS.' });

    const preflight = await fetch(`${base}/api/auth/login`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.example',
        'Access-Control-Request-Method': 'POST'
      }
    });
    assert.equal(preflight.status, 403);
    assert.match(preflight.headers.get('content-type'), /application\/json/);
  });
});

test('server.js uses the shared CORS helper', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(server.includes("require('./lib/cors')"));
  assert.ok(server.includes('origin: createOriginChecker()'));
  assert.ok(server.includes("res.status(403).json({ error: 'Origin not allowed by CORS.' })"));
});
