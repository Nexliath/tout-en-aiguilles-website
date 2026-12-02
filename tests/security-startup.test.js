'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const entry = path.join(root, 'server/index.js');

function baseEnv(extra) {
  const env = { ...process.env };
  delete env.JWT_SECRET;
  delete env.ADMIN_PATH;
  delete env.RAILWAY_ENVIRONMENT;
  delete env.STRIPE_SECRET_KEY;
  delete env.PAYPAL_CLIENT_ID;
  delete env.PAYPAL_CLIENT_SECRET;
  env.NODE_ENV = 'production';
  env.PORT = '0';
  env.RAILWAY_VOLUME_MOUNT_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'tea-db-'));
  env.RUN_SEED = 'false';
  env.RUN_FAKE_REVIEWS_SEED = 'false';
  return Object.assign(env, extra);
}

function runServer(env, { until, timeout = 20000 } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tea-cwd-'));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [entry], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish({ code: null, out, err, timedOut: true });
    }, timeout);
    child.stdout.on('data', (buf) => {
      out += buf.toString();
      if (until && out.includes(until)) child.kill('SIGTERM');
    });
    child.stderr.on('data', (buf) => { err += buf.toString(); });
    child.on('exit', (code) => finish({ code, out, err, timedOut: false }));
  });
}

test('production refuse de démarrer sans JWT_SECRET', async () => {
  const adminPath = 'admin-' + 'chemin-test';
  const result = await runServer(baseEnv({ ADMIN_PATH: adminPath }));
  assert.notEqual(result.code, 0);
  assert.match(result.err, /JWT_SECRET/);
  assert.equal(result.err.includes(adminPath), false);
  assert.equal(result.out.includes(adminPath), false);
});

test('production refuse de démarrer sans ADMIN_PATH', async () => {
  const jwt = 'jwt-test-' + 'valeur-non-secrete';
  const result = await runServer(baseEnv({ JWT_SECRET: jwt }));
  assert.notEqual(result.code, 0);
  assert.match(result.err, /ADMIN_PATH/);
  assert.equal(result.err.includes(jwt), false);
  assert.equal(result.out.includes(jwt), false);
});

test('production refuse un secret vide ou blanc', async () => {
  const result = await runServer(baseEnv({ JWT_SECRET: '   ', ADMIN_PATH: '   ' }));
  assert.notEqual(result.code, 0);
  assert.match(result.err, /JWT_SECRET/);
  assert.match(result.err, /ADMIN_PATH/);
});

test('production démarre quand JWT_SECRET et ADMIN_PATH sont fournis', async () => {
  const jwt = 'jwt-test-' + 'present-ok';
  const adminPath = 'admin-' + 'present-ok';
  const result = await runServer(
    baseEnv({ JWT_SECRET: jwt, ADMIN_PATH: adminPath }),
    { until: 'Serveur démarré', timeout: 20000 }
  );
  assert.match(result.out, /Serveur démarré/);
  assert.equal(result.out.includes(jwt), false);
  assert.equal(result.err.includes(jwt), false);
  assert.equal(result.out.includes(adminPath), false);
  assert.equal(result.err.includes(adminPath), false);
  assert.match(result.out, /chemin configuré \(non affiché\)/);
});
