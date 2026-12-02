const express = require('express');
const rateLimit = require('express-rate-limit');
const db = require('../db/database');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { sendNewOrderNotification, sendOrderStatusEmail, sendReviewRequestEmail, sendRelayChangeEmail, sendOversellAlert } = require('../utils/email');
const { logActivity } = require('../utils/activityLog');
const { asyncRoute } = require('../middleware/asyncRoute');
const { isProduction } = require('../utils/secrets');
const { computeDeliveryFee, itemWeightGrams } = require('../utils/delivery');
const { validateCustomer, validateGiftMessage, validatePromoCodeInput } = require('../utils/customerInput');

// Anti-bruteforce : suivi de commande invité (numéro + email requis) —
// limite les tentatives d'énumération d'ID de commande.
const trackOrderLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: { error: 'Trop de tentatives. Réessayez dans 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// ─── Migrations colonnes supplémentaires ─────────────────────
try { db.exec('ALTER TABLE orders ADD COLUMN review_requested_at TEXT'); } catch(e) {}
try { db.exec('ALTER TABLE orders ADD COLUMN tracking_number TEXT'); } catch(e) {}

const router = express.Router();

// ─── Migration : colonnes livraison (ajout silencieux si absentes) ─────────
for (const col of [
  "ALTER TABLE orders ADD COLUMN delivery_type TEXT DEFAULT 'home'",
  'ALTER TABLE orders ADD COLUMN delivery_fee REAL DEFAULT 0',
  'ALTER TABLE orders ADD COLUMN relay_point TEXT',
]) {
  try { db.exec(col); } catch (e) { /* colonne déjà présente */ }
}

// ─── Résolution des lignes de commande (produit + variante) ──
// Un item panier peut porter un variant_id (couleur/motif choisi sur la
// fiche produit — voir product_variants). Avant, seul product_id/qty
// étaient pris en compte : le prix et le libellé de la variante étaient
// perdus entre le panier et la commande. Cette fonction centralise la
// résolution (prix, stock, libellé) pour les 3 chemins de paiement
// (Stripe, PayPal, mode démo) afin qu'ils restent cohérents.
function resolveOrderItems(items) {
  let productsTotal = 0;
  const resolved = [];
  for (const item of items) {
    if (!Number.isInteger(item.qty) || item.qty < 1) {
      throw new Error('Quantité invalide pour un article du panier');
    }
    const product = db.prepare('SELECT * FROM products WHERE id = ? AND is_active = 1').get(item.product_id);
    if (!product) throw new Error(`Produit ${item.product_id} introuvable`);

    let variant = null;
    if (item.variant_id) {
      variant = db.prepare('SELECT * FROM product_variants WHERE id = ? AND product_id = ? AND is_active = 1').get(item.variant_id, item.product_id);
      if (!variant) throw new Error(`Option choisie indisponible pour ${product.name}`);
    }

    const stock = variant ? variant.stock : product.stock;
    if (stock < item.qty) throw new Error(`Stock insuffisant pour ${product.name}${variant ? ' (' + variant.label + ')' : ''}`);

    const price = variant && variant.price != null ? variant.price : product.price;
    const images = variant && JSON.parse(variant.images || '[]').length > 0
      ? JSON.parse(variant.images || '[]')
      : JSON.parse(product.images || '[]');

    productsTotal += price * item.qty;
    resolved.push({
      product_id: item.product_id,
      name: product.name,
      price,
      qty: item.qty,
      image: images[0] || '',
      variant_id: variant ? variant.id : null,
      variant_label: variant ? variant.label : null,
      weight_grams: itemWeightGrams(product),
    });
  }
  return { resolved, productsTotal };
}

// Décrémente le stock du produit ou, si l'article porte une variante, le
// stock de cette variante — via une seule requête UPDATE atomique avec garde
// WHERE stock >= ?. Le stock disponible n'est vérifié qu'à la création de la
// commande (resolveOrderItems, plus haut), pas au moment de cette
// décrémentation qui n'arrive qu'après confirmation du paiement (webhook
// Stripe, capture PayPal) — un délai pendant lequel une autre commande a pu
// épuiser le stock restant. En passant par une garde SQL plutôt qu'un
// SELECT-puis-UPDATE, cette fonction ne peut jamais faire passer le stock
// sous zéro, même si deux commandes se finalisent presque simultanément
// pour le dernier exemplaire. Comme la commande est déjà payée à ce stade,
// on ne peut pas simplement la refuser : le stock est ramené à 0 et les
// articles concernés sont retournés pour que l'appelant alerte la boutique.
function decrementStockForItems(items) {
  const oversold = [];
  for (const item of items) {
    let result;
    if (item.variant_id) {
      result = db.prepare('UPDATE product_variants SET stock = stock - ? WHERE id = ? AND stock >= ?').run(item.qty, item.variant_id, item.qty);
      if (result.changes === 0) db.prepare('UPDATE product_variants SET stock = 0 WHERE id = ?').run(item.variant_id);
    } else {
      result = db.prepare('UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?').run(item.qty, item.product_id, item.qty);
      if (result.changes === 0) db.prepare('UPDATE products SET stock = 0 WHERE id = ?').run(item.product_id);
    }
    if (result.changes === 0) oversold.push(item);
  }
  return oversold;
}

// Envoie l'alerte de survente à la boutique sans jamais faire échouer le
// flux de paiement qui vient d'aboutir (le client a déjà été débité).
function alertIfOversold(order, oversoldItems) {
  if (!oversoldItems || !oversoldItems.length) return;
  console.error(`⚠️ Survente commande #${order.id} :`, oversoldItems.map(i => `${i.name} x${i.qty}`).join(', '));
  sendOversellAlert(order, oversoldItems).catch(err => console.error('Erreur envoi alerte survente:', err.message));
}

// Frais fixe d'emballage cadeau (miroir de la valeur codée en dur côté client dans panier.html)
const GIFT_WRAP_FEE = 2;

// ─── Validation serveur des codes promo ──────────────────────
// Le total réduit calculé côté client (panier.html) n'est JAMAIS pris en
// compte pour le paiement réel — on revalide et recalcule tout ici pour
// éviter qu'un client ne fabrique sa propre réduction. Reprend la même
// logique que GET /api/promo/validate.
function validatePromoCode(code, subtotal) {
  if (!code) return { discount: 0, promo: null };
  const promo = db.prepare('SELECT * FROM promo_codes WHERE code = ? COLLATE NOCASE AND is_active = 1').get(String(code).trim());
  if (!promo) throw new Error('Code promo invalide ou expiré');
  if (promo.expires_at && new Date(promo.expires_at) < new Date()) throw new Error('Code promo expiré');
  if (promo.max_uses !== null && promo.uses_count >= promo.max_uses) throw new Error("Ce code a atteint sa limite d'utilisation");
  if (subtotal < promo.min_order) throw new Error(`Commande minimum de ${promo.min_order.toFixed(2)} € requise pour le code ${promo.code}`);
  const discount = promo.discount_type === 'percent'
    ? Math.min(subtotal * promo.value / 100, subtotal)
    : Math.min(promo.value, subtotal);
  return { discount: Math.round(discount * 100) / 100, promo };
}

// N'incrémente le compteur d'utilisation qu'au paiement effectif (même
// moment que la décrémentation du stock), pas à la simple création d'une
// commande "pending" — sinon un panier abandonné consommerait quand même
// le quota max_uses du code.
function incrementPromoUsage(code) {
  if (!code) return;
  try { db.prepare('UPDATE promo_codes SET uses_count = uses_count + 1 WHERE code = ? COLLATE NOCASE').run(code); } catch (e) { console.error('incrementPromoUsage error:', e.message); }
}

function itemsForStorage(items) {
  return items.map(({ weight_grams, ...rest }) => rest);
}

function paypalCredentialsPresent() {
  const cid = process.env.PAYPAL_CLIENT_ID;
  const sec = process.env.PAYPAL_CLIENT_SECRET;
  return !!(cid && sec && String(cid).trim() && String(sec).trim());
}

const CARD_UNAVAILABLE = 'Le paiement par carte est temporairement indisponible. Aucune commande n\'a été encaissée.';
const PAYPAL_UNAVAILABLE = 'Le paiement PayPal est temporairement indisponible. Aucune commande n\'a été encaissée.';

// Valide le corps checkout/PayPal, ignore delivery.fee (recalcul serveur)
// et ne touche ni au stock ni aux promos. Les erreurs métier portent statusCode.
async function prepareCheckout(body) {
  const payload = body && typeof body === 'object' ? body : {};
  const { items, customer, delivery, gift_wrap, gift_message, promo_code } = payload;
  if (!Array.isArray(items) || items.length === 0) {
    const err = new Error('Panier vide');
    err.statusCode = 400;
    throw err;
  }
  if (items.length > 50) {
    const err = new Error('Panier trop volumineux');
    err.statusCode = 400;
    throw err;
  }

  let customerClean;
  let giftMessage;
  let promoInput;
  try {
    customerClean = validateCustomer(customer);
    giftMessage = validateGiftMessage(gift_message);
    promoInput = validatePromoCodeInput(promo_code);
  } catch (e) {
    if (!e.statusCode) e.statusCode = 400;
    throw e;
  }

  const deliveryType = delivery && delivery.type ? delivery.type : 'home';
  const relayRaw = delivery && Object.prototype.hasOwnProperty.call(delivery, 'relay_point')
    ? delivery.relay_point
    : null;

  let orderItems;
  let productsTotal;
  try {
    ({ resolved: orderItems, productsTotal } = resolveOrderItems(items));
  } catch (e) {
    if (!e.statusCode) e.statusCode = 400;
    throw e;
  }

  let promoResult;
  try {
    promoResult = validatePromoCode(promoInput, productsTotal);
  } catch (e) {
    if (!e.statusCode) e.statusCode = 400;
    throw e;
  }

  const giftWrap = !!gift_wrap;
  const giftFee = giftWrap ? GIFT_WRAP_FEE : 0;
  const deliveryFee = await computeDeliveryFee({
    type: deliveryType,
    country: customerClean.country,
    postal_code: customerClean.postal_code,
    address: customerClean.address,
    city: customerClean.city,
    items: orderItems,
    relay_point: relayRaw,
    productsTotal,
  });
  customerClean.country = 'France';

  const total = Math.max(0, Math.round((productsTotal + deliveryFee + giftFee - promoResult.discount) * 100) / 100);
  const relayPoint = deliveryType === 'relay' && typeof relayRaw === 'string' ? relayRaw.trim() : null;

  return {
    customerClean,
    deliveryType,
    deliveryFee,
    relayPoint,
    orderItems,
    productsTotal,
    promoResult,
    giftWrap,
    giftFee,
    giftMessage,
    total,
  };
}

function sendPrepareError(res, e) {
  const status = e.statusCode && e.statusCode >= 400 && e.statusCode < 500 ? e.statusCode : 400;
  return res.status(status).json({ error: e.message || 'Requête invalide' });
}

// Stripe — initialisé uniquement si la clé est disponible
let stripe = null;
if (process.env.STRIPE_SECRET_KEY) {
  stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
}

// ─── PayPal helpers ──────────────────────────────────────────
const PAYPAL_BASE = () => process.env.PAYPAL_MODE === 'live'
  ? 'https://api-m.paypal.com'
  : 'https://api-m.sandbox.paypal.com';

async function getPayPalToken() {
  const cid = process.env.PAYPAL_CLIENT_ID;
  const sec = process.env.PAYPAL_CLIENT_SECRET;
  if (!cid || !sec) return null;
  const creds = Buffer.from(`${cid}:${sec}`).toString('base64');
  const r = await fetch(`${PAYPAL_BASE()}/v1/oauth2/token`, {
    method: 'POST',
    headers: { 'Authorization': `Basic ${creds}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  const d = await r.json();
  return d.access_token || null;
}

async function paypalRequest(method, path, body, token) {
  const r = await fetch(`${PAYPAL_BASE()}${path}`, {
    method,
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { ok: r.ok, status: r.status, data: await r.json() };
}

// POST /api/orders/checkout — créer une session Stripe Checkout
router.post('/checkout', asyncRoute(async (req, res) => {
  const { success_url, cancel_url } = req.body || {};
  let prepared;
  try {
    prepared = await prepareCheckout(req.body);
  } catch (e) {
    return sendPrepareError(res, e);
  }

  // delivery.fee envoyé par le client est ignoré : deliveryFee vient du serveur.
  const {
    customerClean, deliveryType, deliveryFee, relayPoint, orderItems,
    promoResult, giftWrap, giftFee, giftMessage, total,
  } = prepared;

  // Sans clé Stripe : en production, refus net (aucune commande). Hors
  // production, une commande pending peut être créée mais jamais payée,
  // et ni le stock ni le code promo ne sont consommés.
  if (!stripe && isProduction()) {
    return res.status(503).json({ error: CARD_UNAVAILABLE });
  }

  const lineItems = orderItems.map(oi => ({
    price_data: {
      currency: 'eur',
      product_data: {
        name: oi.variant_label ? `${oi.name} — ${oi.variant_label}` : oi.name,
        images: oi.image ? [`${process.env.BASE_URL || 'http://localhost:3000'}${oi.image}`] : [],
      },
      unit_amount: Math.round(oi.price * 100),
    },
    quantity: oi.qty,
  }));

  // Ajouter les frais de livraison comme ligne Stripe (si > 0)
  if (deliveryFee > 0) {
    const deliveryLabel = deliveryType === 'home'
      ? 'Livraison à domicile (Mondial Relay)'
      : 'Livraison Point Relais (Mondial Relay)';
    lineItems.push({
      price_data: {
        currency: 'eur',
        product_data: { name: deliveryLabel },
        unit_amount: Math.round(deliveryFee * 100),
      },
      quantity: 1,
    });
  }

  // Emballage cadeau comme ligne Stripe distincte (si coché)
  if (giftFee > 0) {
    lineItems.push({
      price_data: {
        currency: 'eur',
        product_data: { name: '🎁 Emballage cadeau' },
        unit_amount: Math.round(giftFee * 100),
      },
      quantity: 1,
    });
  }

  // Créer la commande en base (status: pending — le paiement réel confirmera)
  const orderData = JSON.stringify(itemsForStorage(orderItems));

  const orderResult = db.prepare(`
    INSERT INTO orders (user_id, email, first_name, last_name, address, city, postal_code, country, total, items, notes, delivery_type, delivery_fee, relay_point, gift_wrap, gift_message, gift_wrap_fee, promo_code, promo_discount)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    customerClean.user_id,
    customerClean.email, customerClean.first_name, customerClean.last_name,
    customerClean.address, customerClean.city, customerClean.postal_code, customerClean.country,
    total, orderData, customerClean.notes,
    deliveryType, deliveryFee, relayPoint,
    giftWrap ? 1 : 0, giftMessage || null, giftFee,
    promoResult.promo ? promoResult.promo.code : null, promoResult.discount
  );

  const orderId = orderResult.lastInsertRowid;

  // Mode démo hors production : ne jamais marquer payé, ne jamais décrémenter
  // le stock, ne jamais consommer le code promo.
  if (!stripe) {
    return res.json({
      demo: true,
      paid: false,
      order_id: orderId,
      message: 'Paiement non configuré : commande enregistrée en attente, aucun encaissement.',
    });
  }

  // Avec Stripe : envoyer notification boutique dès la création (statut pending)
  const pendingOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  if (pendingOrder) {
    sendNewOrderNotification({ ...pendingOrder, items: JSON.parse(pendingOrder.items || '[]') }).catch(console.error);
  }

  // Session Stripe réelle — la réduction promo est appliquée via un coupon
  // ponctuel (montant exact recalculé côté serveur), pas en modifiant les
  // prix des lignes produit.
  try {
    let discounts;
    if (promoResult.discount > 0) {
      const coupon = await stripe.coupons.create({
        amount_off: Math.round(promoResult.discount * 100),
        currency: 'eur',
        duration: 'once',
        name: `Code ${promoResult.promo.code}`,
      });
      discounts = [{ coupon: coupon.id }];
    }
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: lineItems,
      mode: 'payment',
      ...(discounts ? { discounts } : {}),
      success_url: success_url || `${process.env.BASE_URL || 'http://localhost:3000'}/commande-confirmee.html?order=${orderId}`,
      cancel_url: cancel_url || `${process.env.BASE_URL || 'http://localhost:3000'}/panier.html`,
      customer_email: customerClean.email,
      metadata: { order_id: String(orderId) },
    });
    db.prepare('UPDATE orders SET stripe_session_id = ? WHERE id = ?').run(session.id, orderId);
    res.json({ checkout_url: session.url, session_id: session.id, order_id: orderId });
  } catch (e) {
    res.status(500).json({ error: `Erreur Stripe : ${e.message}` });
  }
}));

// POST /api/orders/webhook — Stripe webhook
router.post('/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) return res.json({ received: true });
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (e) {
    return res.status(400).send(`Webhook Error: ${e.message}`);
  }
  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const orderId = session.metadata?.order_id;
    if (orderId) {
      const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
      // Idempotence : Stripe rejoue un webhook tant qu'il ne reçoit pas de
      // réponse 2xx rapide (timeout, coupure réseau...), et peut aussi
      // livrer un même événement en double. Sans cette vérification, un
      // rejeu décrémenterait le stock une seconde fois pour une commande
      // déjà marquée payée (contrairement à /paypal/capture, déjà protégé).
      if (order && !['paid', 'shipped', 'delivered'].includes(order.status)) {
        db.prepare('UPDATE orders SET status = ?, stripe_payment_intent = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .run('paid', session.payment_intent, orderId);
        const parsedItems = JSON.parse(order.items || '[]');
        const oversoldItems = decrementStockForItems(parsedItems);
        incrementPromoUsage(order.promo_code);
        // Email client : paiement confirmé + facture
        sendOrderStatusEmail({ ...order, status: 'paid', items: parsedItems }).catch(console.error);
        alertIfOversold(order, oversoldItems);
      }
    }
  }
  res.json({ received: true });
});

// GET /api/orders/my — mes commandes
router.get('/my', requireAuth, (req, res) => {
  const orders = db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC').all(req.user.id)
    .map(o => ({ ...o, items: JSON.parse(o.items || '[]') }));
  res.json(orders);
});

// GET /api/orders/track?order_id=X&email=Y — suivi de commande invité
// Aucun compte requis : le numéro de commande + l'email associé suffisent
// (comme sur la plupart des sites e-commerce). Ne renvoie que les infos
// utiles au suivi, pas les données de compte.
router.get('/track', trackOrderLimiter, (req, res) => {
  const { order_id, email } = req.query;
  if (!order_id || !email) return res.status(400).json({ error: 'Numéro de commande et email requis' });

  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(order_id);
  if (!order || !order.email || order.email.toLowerCase() !== String(email).trim().toLowerCase()) {
    return res.status(404).json({ error: 'Aucune commande trouvée avec ce numéro et cet email' });
  }

  res.json({
    id: order.id,
    status: order.status,
    tracking_number: order.tracking_number || null,
    created_at: order.created_at,
    updated_at: order.updated_at,
    total: order.total,
    items: JSON.parse(order.items || '[]'),
    delivery_type: order.delivery_type,
    relay_point: order.relay_point || null,
    city: order.city || null,
    postal_code: order.postal_code || null,
  });
});

// ─── GET /api/orders/review-reminders — envoi des demandes d'avis J+8 ──
// Protégé par CRON_SECRET (header x-cron-secret ou query ?secret=)
// Appelé chaque jour à 10h par le scheduled task Cowork
// IMPORTANT : doit rester déclarée AVANT la route GET /:id ci-dessous,
// sinon Express matche /:id en premier (id = "review-reminders") et cette
// route n'est jamais atteinte (bug corrigé — elle était placée après /:id).
router.get('/review-reminders', asyncRoute(async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const provided = req.headers['x-cron-secret'] || req.query.secret;
  if (secret && provided !== secret) {
    return res.status(401).json({ error: 'Non autorisé' });
  }

  const eligible = db.prepare(`
    SELECT * FROM orders
    WHERE status = 'delivered'
    AND review_requested_at IS NULL
    AND updated_at <= datetime('now', '-7 days')
  `).all();

  let sent = 0, errors = 0;
  for (const order of eligible) {
    try {
      await sendReviewRequestEmail({ ...order, items: JSON.parse(order.items || '[]') });
      db.prepare('UPDATE orders SET review_requested_at = CURRENT_TIMESTAMP WHERE id = ?').run(order.id);
      sent++;
    } catch (e) {
      console.error(`Review reminder error order #${order.id}:`, e.message);
      errors++;
    }
  }
  console.log(`📧 Review reminders: ${sent} envoyé(s), ${errors} erreur(s), ${eligible.length - sent - errors} ignoré(s)`);
  res.json({ processed: eligible.length, sent, errors });
}));

// GET /api/orders/:id — détail commande
router.get('/:id', requireAuth, (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Commande introuvable' });
  if (req.user.role !== 'admin' && order.user_id !== req.user.id) {
    return res.status(403).json({ error: 'Accès refusé' });
  }
  res.json({ ...order, items: JSON.parse(order.items || '[]') });
});

// ─── Admin ──────────────────────────────────────────────────

// GET /api/orders — toutes les commandes (admin)
router.get('/', requireAdmin, (req, res) => {
  const { status } = req.query;
  let query = 'SELECT * FROM orders';
  const params = [];
  if (status) { query += ' WHERE status = ?'; params.push(status); }
  query += ' ORDER BY created_at DESC';
  const orders = db.prepare(query).all(...params).map(o => ({ ...o, items: JSON.parse(o.items || '[]') }));
  res.json(orders);
});

// Transitions de statut autorisées (empêche par ex. de repasser une commande
// déjà expédiée/livrée à "en attente", ou de modifier une commande annulée).
// Une commande peut toujours être déplacée vers son statut actuel (no-op, ignoré).
const ORDER_STATUS_TRANSITIONS = {
  pending: ['paid', 'cancelled'],
  paid: ['shipped', 'cancelled'],
  shipped: ['delivered', 'cancelled'],
  delivered: [],
  cancelled: [],
};

// ─── PUT /api/orders/bulk/status — changement de statut groupé ─
// IMPORTANT : cette route DOIT être déclarée avant PUT /:id/status ci-dessous
// — sinon Express fait correspondre '/bulk/status' à '/:id/status' (avec
// id='bulk') et cette route n'est jamais atteinte. C'est exactement ce qui
// s'est produit ici : le changement de statut groupé était silencieusement
// no-op depuis son introduction (aucune ligne mise à jour, id='bulk' ne
// correspondant à aucune commande), jusqu'à ce que le test local du round 4
// le révèle.
router.put('/bulk/status', requireAdmin, (req, res) => {
  const { ids, status } = req.body;
  const valid = ['pending', 'paid', 'shipped', 'delivered', 'cancelled'];
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'Aucune commande sélectionnée' });
  if (!valid.includes(status)) return res.status(400).json({ error: 'Statut invalide' });

  const update = db.prepare('UPDATE orders SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?');
  let updated = 0;
  const skipped = [];
  for (const id of ids) {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    if (!order) continue;
    if (order.status === status) continue; // déjà dans cet état, rien à faire
    const allowed = ORDER_STATUS_TRANSITIONS[order.status] || [];
    if (!allowed.includes(status)) {
      skipped.push({ id: order.id, from: order.status });
      continue;
    }
    update.run(status, id);
    updated++;
    if (order.email) {
      sendOrderStatusEmail({ ...order, status, items: JSON.parse(order.items || '[]') }).catch(console.error);
    }
  }
  logActivity(req.user, 'Statut commandes modifié (groupé)', `${updated} commande(s) → ${status}${skipped.length ? `, ${skipped.length} ignorée(s)` : ''}`);
  res.json({ success: true, updated, skipped });
});

// PUT /api/orders/:id/status — changer le statut d'une commande individuelle
// (+ tracking_number optionnel). Contrairement au changement groupé
// ci-dessus, ceci reste un override manuel délibéré par l'admin sur UNE
// commande précise — pas de garde de transition ici, volontairement, pour
// permettre de corriger une erreur de statut au cas par cas.
router.put('/:id/status', requireAdmin, (req, res) => {
  const { status, tracking_number } = req.body;
  const valid = ['pending', 'paid', 'shipped', 'delivered', 'cancelled'];
  if (!valid.includes(status)) return res.status(400).json({ error: 'Statut invalide' });
  if (tracking_number !== undefined) {
    db.prepare('UPDATE orders SET status = ?, tracking_number = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(status, tracking_number || null, req.params.id);
  } else {
    db.prepare('UPDATE orders SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(status, req.params.id);
  }
  // Email client à chaque changement de statut
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (order && order.email) {
    sendOrderStatusEmail({ ...order, items: JSON.parse(order.items || '[]') }).catch(console.error);
  }
  logActivity(req.user, 'Statut commande modifié', `#${req.params.id} → ${status}`);
  res.json({ success: true });
});

// PUT /api/orders/:id/relay-point — changer le point relais + notifier le client
router.put('/:id/relay-point', requireAdmin, asyncRoute(async (req, res) => {
  const { relay_point } = req.body;
  if (!relay_point?.trim()) return res.status(400).json({ error: 'Nouveau point relais requis' });
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Commande introuvable' });
  if (order.delivery_type !== 'relay') return res.status(400).json({ error: 'Cette commande n\'est pas une livraison en point relais' });
  const oldRelay = order.relay_point;
  db.prepare('UPDATE orders SET relay_point = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(relay_point.trim(), req.params.id);
  try {
    await sendRelayChangeEmail({ ...order, items: JSON.parse(order.items || '[]') }, oldRelay, relay_point.trim());
    res.json({ success: true, notified: true });
  } catch(e) {
    console.error('Relay change email error:', e.message);
    res.json({ success: true, notified: false, error: e.message });
  }
}));

// ─── PayPal : config publique (client_id) ──────────────────────
router.get('/paypal/config', (req, res) => {
  const cid = process.env.PAYPAL_CLIENT_ID;
  if (!cid) return res.json({ enabled: false });
  res.json({ enabled: true, client_id: cid, mode: process.env.PAYPAL_MODE || 'sandbox' });
});

// ─── PayPal : créer une commande ───────────────────────────────
router.post('/paypal/create', asyncRoute(async (req, res) => {
  let prepared;
  try {
    prepared = await prepareCheckout(req.body);
  } catch (e) {
    return sendPrepareError(res, e);
  }

  const {
    customerClean, deliveryType, deliveryFee, relayPoint, orderItems,
    promoResult, giftWrap, giftFee, giftMessage, total,
  } = prepared;

  if (!paypalCredentialsPresent() && isProduction()) {
    return res.status(503).json({ error: PAYPAL_UNAVAILABLE });
  }

  const orderData = JSON.stringify(itemsForStorage(orderItems));
  const result = db.prepare(`
    INSERT INTO orders (user_id, email, first_name, last_name, address, city, postal_code, country, total, items, notes, delivery_type, delivery_fee, relay_point, gift_wrap, gift_message, gift_wrap_fee, promo_code, promo_discount)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    customerClean.user_id, customerClean.email, customerClean.first_name, customerClean.last_name,
    customerClean.address, customerClean.city, customerClean.postal_code, customerClean.country,
    total, orderData, customerClean.notes, deliveryType, deliveryFee, relayPoint,
    giftWrap ? 1 : 0, giftMessage || null, giftFee,
    promoResult.promo ? promoResult.promo.code : null, promoResult.discount
  );
  const orderId = result.lastInsertRowid;

  if (!paypalCredentialsPresent()) {
    return res.json({
      demo: true,
      paid: false,
      order_id: orderId,
      message: 'PayPal non configuré : commande enregistrée en attente, aucun encaissement.',
    });
  }

  const newOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
  sendNewOrderNotification({ ...newOrder, items: itemsForStorage(orderItems) }).catch(console.error);

  const token = await getPayPalToken();
  if (!token) {
    return res.status(503).json({ error: PAYPAL_UNAVAILABLE });
  }

  const { ok, data: ppOrder } = await paypalRequest('POST', '/v2/checkout/orders', {
    intent: 'CAPTURE',
    purchase_units: [{
      reference_id: String(orderId),
      amount: { currency_code: 'EUR', value: total.toFixed(2) },
      description: `Commande Tout en Aiguilles #${orderId}`,
    }],
  }, token);

  if (!ok) return res.status(500).json({ error: `PayPal : ${ppOrder.message || 'erreur inconnue'}` });

  db.prepare('UPDATE orders SET stripe_session_id = ? WHERE id = ?').run(`paypal:${ppOrder.id}`, orderId);
  res.json({ paypal_order_id: ppOrder.id, order_id: orderId });
}));

// ─── PayPal : capturer le paiement ─────────────────────────────
router.post('/paypal/capture', asyncRoute(async (req, res) => {
  const { paypal_order_id, order_id } = req.body;
  if (!paypal_order_id || !order_id) return res.status(400).json({ error: 'Données manquantes' });

  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(order_id);
  if (!order) return res.status(404).json({ error: 'Commande introuvable' });

  // Le lien commande ↔ ordre PayPal est enregistré à la création (voir
  // /paypal/create, stripe_session_id = "paypal:<id>"). Sans cette
  // vérification, n'importe qui pourrait payer une commande, récupérer un
  // paypal_order_id capturé valide, puis le réutiliser ici avec l'order_id
  // d'une AUTRE commande (la sienne ou celle d'un invité) pour la faire
  // passer en "payée" sans jamais la payer.
  if (order.stripe_session_id !== `paypal:${paypal_order_id}`) {
    return res.status(400).json({ error: 'Cet identifiant PayPal ne correspond pas à cette commande.' });
  }

  // Idempotence : évite de re-décrémenter le stock ou de ré-incrémenter
  // l'usage du code promo si la capture est rejouée (double-clic, requête
  // renvoyée après une coupure réseau côté client).
  if (['paid', 'shipped', 'delivered'].includes(order.status)) {
    return res.json({ success: true, order_id, already_processed: true });
  }

  const token = await getPayPalToken();
  if (!token) return res.status(503).json({ error: PAYPAL_UNAVAILABLE });

  const { ok, data: capture } = await paypalRequest('POST', `/v2/checkout/orders/${paypal_order_id}/capture`, {}, token);
  if (!ok || capture.status !== 'COMPLETED') {
    return res.status(400).json({ error: `Paiement non complété : ${capture.status || 'erreur'}` });
  }

  // Vérifie que le montant réellement capturé par PayPal correspond au total
  // de la commande enregistrée en base — empêche toute divergence entre ce
  // qui a été payé et ce qui est marqué payé.
  const capturedAmount = Number(capture.purchase_units?.[0]?.payments?.captures?.[0]?.amount?.value);
  if (!capturedAmount || Math.abs(capturedAmount - Number(order.total)) > 0.01) {
    console.error(`PayPal : montant capturé (${capturedAmount}) ≠ total commande #${order_id} (${order.total})`);
    return res.status(400).json({ error: 'Le montant payé ne correspond pas au total de la commande.' });
  }

  db.prepare('UPDATE orders SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run('paid', order_id);
  const parsedItems = JSON.parse(order.items || '[]');
  const oversoldItems = decrementStockForItems(parsedItems);
  incrementPromoUsage(order.promo_code);
  sendOrderStatusEmail({ ...order, status: 'paid', items: parsedItems }).catch(console.error);
  alertIfOversold(order, oversoldItems);
  res.json({ success: true, order_id });
}));

module.exports = router;
