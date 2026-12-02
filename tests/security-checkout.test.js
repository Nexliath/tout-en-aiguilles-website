'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const tmpDb = fs.mkdtempSync(path.join(os.tmpdir(), 'tea-checkout-'));
delete process.env.STRIPE_SECRET_KEY;
delete process.env.STRIPE_WEBHOOK_SECRET;
delete process.env.PAYPAL_CLIENT_ID;
delete process.env.PAYPAL_CLIENT_SECRET;
delete process.env.PAYPAL_CLIENT_SECRET;
delete process.env.RAILWAY_ENVIRONMENT;
delete process.env.BREVO_API_KEY;
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-not-a-production-secret';
process.env.ADMIN_PATH = 'test-admin-path';
process.env.RAILWAY_VOLUME_MOUNT_PATH = tmpDb;

const express = require('express');
const { computeDeliveryFee } = require('../server/utils/delivery');
const db = require('../server/db/database');
const ordersRouter = require('../server/routes/orders');
const authRouter = require('../server/routes/auth');

const app = express();
app.use(express.json());
app.use('/api/orders', ordersRouter);
app.use('/api/auth', authRouter);

let server;
let baseUrl;

function customer(extra = {}) {
  return {
    email: 'client@example.com',
    first_name: 'Camille',
    last_name: 'Martin',
    address: '10 rue des Fleurs',
    city: 'Paris',
    postal_code: '75002',
    country: 'France',
    ...extra,
  };
}

async function api(method, urlPath, body) {
  const res = await fetch(baseUrl + urlPath, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body == null ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json };
}

test.before(async () => {
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

test('la grille serveur ignore le fee client et rejette type ou pays invalides', async () => {
  const home = await computeDeliveryFee({
    type: 'home',
    country: 'France',
    postal_code: '69001',
    address: '1 rue',
    city: 'Lyon',
    items: [{ qty: 2, weight_grams: 350 }],
    productsTotal: 80,
  });
  assert.equal(home, 8);

  const relay = await computeDeliveryFee({
    type: 'relay',
    country: 'fr',
    postal_code: '33000',
    address: '2 quai',
    city: 'Bordeaux',
    items: [{ qty: 1, weight_grams: 0 }],
    relay_point: 'Relais Test — 2 quai, 33000 Bordeaux',
    productsTotal: 10,
  });
  assert.equal(relay, 4.1);

  const handover = await computeDeliveryFee({
    type: 'handover',
    country: 'France',
    postal_code: '75011',
    address: '5 rue',
    city: 'Paris',
    items: [{ qty: 1, weight_grams: 100 }],
    productsTotal: 200,
  });
  assert.equal(handover, 0);

  await assert.rejects(
    () => computeDeliveryFee({
      type: 'drone',
      country: 'France',
      postal_code: '75002',
      address: '1 rue',
      city: 'Paris',
      items: [{ qty: 1, weight_grams: 10 }],
    }),
    /Mode de livraison invalide/
  );

  await assert.rejects(
    () => computeDeliveryFee({
      type: 'home',
      country: 'Narnia',
      postal_code: '75002',
      address: '1 rue',
      city: 'Paris',
      items: [{ qty: 1, weight_grams: 10 }],
    }),
    /Pays de livraison non pris en charge/
  );

  await assert.rejects(
    () => computeDeliveryFee({
      type: 'home',
      country: 'France',
      postal_code: '75002',
      address: '1 rue',
      city: 'Paris',
      items: [{ qty: 1, weight_grams: -5 }],
    }),
    /Poids article invalide/
  );

  await assert.rejects(
    () => computeDeliveryFee({
      type: 'handover',
      country: 'France',
      postal_code: '69001',
      address: '1 place Bellecour',
      city: 'Lyon',
      items: [{ qty: 1, weight_grams: 10 }],
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ features: [{ geometry: { coordinates: [4.8357, 45.764] } }] }),
      }),
    }),
    /Remise en main propre non disponible/
  );
});

test('checkout ignore un fee falsifié, valide les champs, et refuse le paiement en production', async () => {
  const product = db.prepare(
    'INSERT INTO products (name, slug, description, price, stock, images, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)'
  ).run('Peluche sécurité', 'peluche-securite-' + Date.now(), 'Test', 12.5, 4, '[]');
  const productId = Number(product.lastInsertRowid);
  db.prepare(
    'INSERT INTO promo_codes (code, discount_type, value, min_order, max_uses, uses_count, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)'
  ).run('SECU10', 'percent', 10, 0, 3, 0);

  const stockOf = () => db.prepare('SELECT stock FROM products WHERE id = ?').get(productId).stock;
  const promoUses = () => db.prepare('SELECT uses_count FROM promo_codes WHERE code = ?').get('SECU10').uses_count;
  const paidCount = () => db.prepare("SELECT COUNT(*) AS n FROM orders WHERE status = 'paid'").get().n;

  process.env.NODE_ENV = 'test';
  const forged = await api('POST', '/api/orders/checkout', {
    items: [{ product_id: productId, qty: 1, price: 0.01, weight: 99999 }],
    customer: customer(),
    delivery: { type: 'home', fee: 0 },
    promo_code: 'SECU10',
  });
  assert.equal(forged.status, 200);
  assert.equal(forged.json.demo, true);
  assert.equal(forged.json.paid, false);
  const order = db.prepare('SELECT status, delivery_fee, total, promo_code FROM orders WHERE id = ?').get(forged.json.order_id);
  assert.equal(order.status, 'pending');
  assert.equal(order.delivery_fee, 8);
  assert.equal(order.total, 19.25);
  assert.equal(stockOf(), 4);
  assert.equal(promoUses(), 0);

  const negative = await api('POST', '/api/orders/checkout', {
    items: [{ product_id: productId, qty: 1 }],
    customer: customer({ email: 'autre@example.com' }),
    delivery: { type: 'relay', fee: -12, relay_point: 'Relais Opéra — 1 rue, 75002 Paris' },
  });
  assert.equal(negative.status, 200);
  const relayOrder = db.prepare('SELECT status, delivery_fee, total FROM orders WHERE id = ?').get(negative.json.order_id);
  assert.equal(relayOrder.status, 'pending');
  assert.equal(relayOrder.delivery_fee, 4.1);
  assert.equal(relayOrder.total, 16.6);
  assert.equal(stockOf(), 4);

  const paris = await api('POST', '/api/orders/checkout', {
    items: [{ product_id: productId, qty: 1 }],
    customer: customer({ postal_code: '75008' }),
    delivery: { type: 'handover', fee: 99 },
  });
  assert.equal(paris.status, 200);
  const freeOrder = db.prepare('SELECT delivery_fee, total, status FROM orders WHERE id = ?').get(paris.json.order_id);
  assert.equal(freeOrder.delivery_fee, 0);
  assert.equal(freeOrder.total, 12.5);
  assert.equal(freeOrder.status, 'pending');

  const beforeInvalid = db.prepare('SELECT COUNT(*) AS n FROM orders').get().n;
  const badType = await api('POST', '/api/orders/checkout', {
    items: [{ product_id: productId, qty: 1 }],
    customer: customer(),
    delivery: { type: 'drone', fee: 0 },
  });
  assert.equal(badType.status, 400);
  assert.match(badType.json.error, /livraison/i);

  const badCountry = await api('POST', '/api/orders/checkout', {
    items: [{ product_id: productId, qty: 1 }],
    customer: customer({ country: 'Narnia' }),
    delivery: { type: 'home', fee: 0 },
  });
  assert.equal(badCountry.status, 400);
  assert.match(badCountry.json.error, /Pays/);

  const longAddress = await api('POST', '/api/orders/checkout', {
    items: [{ product_id: productId, qty: 1 }],
    customer: customer({ address: 'a'.repeat(201) }),
    delivery: { type: 'home', fee: 0 },
  });
  assert.equal(longAddress.status, 400);
  assert.match(longAddress.json.error, /trop long/);

  const badEmail = await api('POST', '/api/orders/checkout', {
    items: [{ product_id: productId, qty: 1 }],
    customer: customer({ email: 'pas-un-email' }),
    delivery: { type: 'home' },
  });
  assert.equal(badEmail.status, 400);
  assert.match(badEmail.json.error, /email/i);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, beforeInvalid);

  const ordersBeforeProd = db.prepare('SELECT COUNT(*) AS n FROM orders').get().n;
  const paidBefore = paidCount();
  process.env.NODE_ENV = 'production';

  const stripeDown = await api('POST', '/api/orders/checkout', {
    items: [{ product_id: productId, qty: 1 }],
    customer: customer({ email: 'prod@example.com' }),
    delivery: { type: 'home', fee: 0 },
    promo_code: 'SECU10',
  });
  assert.equal(stripeDown.status, 503);
  assert.equal(stripeDown.json.demo, undefined);
  assert.match(stripeDown.json.error, /indisponible/);

  const paypalDown = await api('POST', '/api/orders/paypal/create', {
    items: [{ product_id: productId, qty: 1 }],
    customer: customer({ email: 'prod-pp@example.com' }),
    delivery: { type: 'home', fee: 0 },
    promo_code: 'SECU10',
  });
  assert.equal(paypalDown.status, 503);
  assert.equal(paypalDown.json.paid, undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, ordersBeforeProd);
  assert.equal(paidCount(), paidBefore);
  assert.equal(stockOf(), 4);
  assert.equal(promoUses(), 0);

  process.env.NODE_ENV = 'test';
});

test('register rejette un email invalide, un champ trop long et un mot de passe trop long', async () => {
  const badMail = await api('POST', '/api/auth/register', {
    email: 'pas-un-email',
    password: 'Abcdef1!',
    first_name: 'Ada',
    last_name: 'Lovelace',
  });
  assert.equal(badMail.status, 400);
  assert.match(badMail.json.error, /email/i);

  const longName = await api('POST', '/api/auth/register', {
    email: 'ada@example.com',
    password: 'Abcdef1!',
    first_name: 'A'.repeat(81),
    last_name: 'Lovelace',
  });
  assert.equal(longName.status, 400);
  assert.match(longName.json.error, /trop long/);

  const longPassword = await api('POST', '/api/auth/register', {
    email: 'ada@example.com',
    password: 'A1!' + 'x'.repeat(130),
    first_name: 'Ada',
    last_name: 'Lovelace',
  });
  assert.equal(longPassword.status, 400);
  assert.match(longPassword.json.error, /trop long/);

  const users = db.prepare('SELECT COUNT(*) AS n FROM users WHERE email = ?').get('ada@example.com').n;
  assert.equal(users, 0);

  const originalLog = console.log;
  console.log = (...args) => {
    const text = args.map((part) => String(part)).join(' ');
    if (text.includes('MODE DÉMO') || text.includes('verify-email') || text.includes('token=') || text.includes('Destinataire')) return;
    originalLog(...args);
  };
  try {
    const ok = await api('POST', '/api/auth/register', {
      email: 'ada@example.com',
      password: 'Abcdef1!',
      first_name: 'Ada',
      last_name: 'Lovelace',
      username: 'AdaLovelace',
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.pending_verification, true);
  } finally {
    console.log = originalLog;
  }
});
