process.env.NODE_ENV = 'test';
delete process.env.RAILWAY_ENVIRONMENT;
delete process.env.RAILWAY_VOLUME_MOUNT_PATH;
delete process.env.CLOUDINARY_CLOUD_NAME;
delete process.env.CLOUDINARY_API_KEY;
delete process.env.CLOUDINARY_API_SECRET;
process.env.CLOUDINARY_ENABLED = 'false';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const multer = require('multer');
const { DatabaseSync } = require('node:sqlite');
const { errorHandler } = require('../server/middleware/errorHandler');
const { databaseHealth } = require('../server/utils/health');
const app = require('../server/index');

function request(handler, { path = '/', method = 'GET', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const server = handler.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const req = http.request({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          server.close(() => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let json = null;
            try { json = JSON.parse(raw); } catch { /* html */ }
            resolve({ status: res.statusCode, raw, json });
          });
        });
      });
      req.on('error', (err) => {
        server.close(() => reject(err));
      });
      if (body) req.write(body);
      req.end();
    });
  });
}

test('SELECT 1 sur une base saine renvoie ok, une base fermée renvoie 503', () => {
  const db = new DatabaseSync(':memory:');
  const ok = databaseHealth({
    prepare(sql) {
      assert.equal(sql, 'SELECT 1 AS ok');
      const stmt = db.prepare(sql);
      return { get: () => stmt.get() };
    },
  });
  assert.equal(ok.httpStatus, 200);
  assert.equal(ok.body.status, 'ok');
  assert.equal(ok.body.version, '1.0.0');
  assert.equal(Object.keys(ok.body).length, 2);
  db.close();

  const down = databaseHealth({
    prepare() {
      return { get() { throw new Error('database is closed'); } };
    },
  });
  assert.equal(down.httpStatus, 503);
  assert.equal(down.body.status, 'error');
  assert.equal(down.body.version, '1.0.0');
});

test('GET /api/health exécute SELECT 1 et répond 200', async () => {
  const res = await request(app, { path: '/api/health' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { status: 'ok', version: '1.0.0' });
});

test('une origine non autorisée reçoit 403, pas 500', async () => {
  const denied = await request(app, {
    path: '/api/health',
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error, 'Not allowed by CORS');
  assert.equal(denied.raw.includes('at '), false);

  const allowed = await request(app, {
    path: '/api/health',
    headers: { Origin: 'https://tout-en-aiguilles.com' },
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.json.status, 'ok');
});

test('le middleware d\'erreur masque la stack en production', async () => {
  const mini = express();
  mini.get('/boom', (req, res, next) => {
    const err = new Error('détail interne');
    err.stack = 'Error: détail interne\n    at secretFunction (/app/server/index.js:1:1)';
    next(err);
  });
  mini.use(errorHandler);

  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const res = await request(mini, { path: '/boom' });
    assert.equal(res.status, 500);
    assert.equal(res.raw.includes('secretFunction'), false);
    assert.equal(res.raw.includes('détail interne'), false);
    assert.equal(res.raw.includes('/app/server/index.js'), false);
    assert.match(res.json.error, /Erreur serveur/);
  } finally {
    process.env.NODE_ENV = previous;
  }
});

test('Multer 2 memoryStorage et limite de taille passent par le middleware d\'erreur', async () => {
  const mini = express();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 } });
  mini.post('/up', upload.single('photo'), (req, res) => {
    res.json({ bytes: req.file.buffer.length, name: req.file.originalname });
  });
  mini.use(errorHandler);

  const boundary = '----teaBoundary';
  const small = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="a.jpg"\r\nContent-Type: image/jpeg\r\n\r\nhi\r\n--${boundary}--\r\n`
  );
  const ok = await request(mini, {
    path: '/up',
    method: 'POST',
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(small.length),
    },
    body: small,
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.bytes, 2);
  assert.equal(ok.json.name, 'a.jpg');

  const bigBody = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="big.jpg"\r\nContent-Type: image/jpeg\r\n\r\n${'x'.repeat(40)}\r\n--${boundary}--\r\n`
  );
  const tooBig = await request(mini, {
    path: '/up',
    method: 'POST',
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(bigBody.length),
    },
    body: bigBody,
  });
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.raw.includes('at '), false);
});
