'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');

function loadEscapeHelpers() {
  const src = fs.readFileSync(path.join(root, 'client/assets/js/main.js'), 'utf8');
  const start = src.indexOf('function escapeHtml');
  const end = src.indexOf('// ─── Consentement cookies');
  assert.ok(start >= 0 && end > start);
  const context = {};
  vm.createContext(context);
  vm.runInContext(src.slice(start, end), context);
  return context;
}

const helpers = loadEscapeHelpers();

test('escapeHtml neutralise script et onerror', () => {
  const { escapeHtml, safeUrl, escapeJsInHtmlAttr } = helpers;
  const payload = '<script>alert(1)</script><img src=x onerror=alert(1)>';
  const escaped = escapeHtml(payload);
  assert.equal(escaped.includes('<'), false);
  assert.equal(escaped.includes('>'), false);
  assert.match(escaped, /&lt;script/);
  assert.doesNotMatch(escaped, /<script/i);
  assert.doesNotMatch(escaped, /<img/i);

  const attr = `<img alt="${escapeHtml(payload)}" src="${escapeHtml(safeUrl('https://cdn.example/a.jpg" onerror="alert(1)'))}">`;
  assert.equal(attr.includes('<script'), false);
  assert.equal(attr.includes('<img src=x'), false);
  assert.match(attr, /src=""/);
  assert.equal(safeUrl('javascript:alert(1)'), '');
  assert.equal(safeUrl('data:text/html,<script>alert(1)</script>'), '');

  const jsBreak = escapeJsInHtmlAttr(`');alert(1);//<img src=x onerror=alert(1)>`);
  const handler = `<button onclick="promote('${jsBreak}')">ok</button>`;
  assert.equal(handler.includes('<img'), false);
  assert.match(handler, /&lt;img/);
  assert.match(handler, /\\'/);
});

test('les templates listés échappent les champs utilisateur cités par l’audit', () => {
  const files = {
    'client/produit.html': fs.readFileSync(path.join(root, 'client/produit.html'), 'utf8'),
    'client/assets/js/main.js': fs.readFileSync(path.join(root, 'client/assets/js/main.js'), 'utf8'),
    'client/compte.html': fs.readFileSync(path.join(root, 'client/compte.html'), 'utf8'),
    'client/panier.html': fs.readFileSync(path.join(root, 'client/panier.html'), 'utf8'),
    'client/admin/index.html': fs.readFileSync(path.join(root, 'client/admin/index.html'), 'utf8'),
    'client/admin/commandes.html': fs.readFileSync(path.join(root, 'client/admin/commandes.html'), 'utf8'),
    'client/admin/utilisateurs.html': fs.readFileSync(path.join(root, 'client/admin/utilisateurs.html'), 'utf8'),
    'client/admin/avis.html': fs.readFileSync(path.join(root, 'client/admin/avis.html'), 'utf8'),
    'client/admin/promo.html': fs.readFileSync(path.join(root, 'client/admin/promo.html'), 'utf8'),
  };

  assert.match(files['client/produit.html'], /escapeHtml\(r\.first_name\)/);
  assert.doesNotMatch(files['client/produit.html'], /\$\{r\.first_name\}/);
  assert.doesNotMatch(files['client/produit.html'], /onclick="openLightbox\('\$\{/);
  assert.match(files['client/assets/js/main.js'], /escapeHtml\(term\)/);
  assert.doesNotMatch(files['client/assets/js/main.js'], /resendVerification\('\$\{email\}'\)/);
  assert.match(files['client/assets/js/main.js'], /safeUrl\(u\.avatar_url\)/);
  assert.match(files['client/compte.html'], /escapeHtml\(a\.label\)/);
  assert.match(files['client/panier.html'], /escapeHtml\(a\.label\)/);
  assert.match(files['client/admin/index.html'], /escapeHtml\(o\.first_name\)/);
  assert.match(files['client/admin/commandes.html'], /escapeHtml\(o\.first_name\)/);
  assert.match(files['client/admin/commandes.html'], /escapeHtml\(o\.notes\)/);
  assert.match(files['client/admin/utilisateurs.html'], /escapeHtml\(u\.first_name\)/);
  assert.match(files['client/admin/utilisateurs.html'], /safeUrl\(u\.avatar_url\)/);
  assert.match(files['client/admin/avis.html'], /escapeHtml\(r\.first_name\)/);
  assert.match(files['client/admin/avis.html'], /escapeHtml\(r\.comment\)/);
  assert.match(files['client/admin/promo.html'], /escapeHtml\(o\.first_name\)/);
  assert.match(files['client/admin/promo.html'], /escapeJsInHtmlAttr\(p\.code\)/);

  const reviewLine = helpers.escapeHtml('<script>alert(1)</script><img src=x onerror=alert(1)>');
  assert.equal(reviewLine.includes('<'), false);
  assert.equal(reviewLine.includes('>'), false);
  assert.doesNotMatch(reviewLine, /<[^>]*onerror\s*=/i);
});

test('node --check sur les fichiers JavaScript modifiés', () => {
  const files = [
    'server/utils/secrets.js',
    'server/utils/delivery.js',
    'server/utils/customerInput.js',
    'server/index.js',
    'server/middleware/auth.js',
    'server/routes/auth.js',
    'server/routes/newsletter.js',
    'server/routes/orders.js',
    'client/assets/js/main.js',
    'tests/security-startup.test.js',
    'tests/security-checkout.test.js',
    'tests/security-xss.test.js',
  ];
  for (const rel of files) {
    const result = spawnSync(process.execPath, ['--check', path.join(root, rel)], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${rel}\n${result.stderr}`);
  }
});
