'use strict';

// Grille tarifaire publiée (client/panier.html, client/livraison.html, CGV) :
//   - domicile Mondial Relay : 8,00 €
//   - point relais Mondial Relay : 4,10 €
//   - remise en main propre : 0 €, uniquement dans la zone Paris
//     (codes 75000–75029, même raccourci que le panier, sinon ≤ 7 km
//     de l'Hôtel de Ville, 48.8534 / 2.3488).
// Il n'existe aucun seuil de gratuité sur le montant du panier : le
// domicile et le relais restent payants quelle que soit la commande.
// Le poids est lu sur les lignes produit en base (colonne weight_grams
// ou weight si elle existe). La grille publiée n'a pas de tranches :
// un poids connu ne change pas le tarif, un poids négatif est rejeté.

const DELIVERY_TYPES = Object.freeze(['home', 'relay', 'handover']);

const DELIVERY_FEES = Object.freeze({
  home: 8.00,
  relay: 4.10,
  handover: 0,
});

const ALLOWED_COUNTRIES = new Set(['france', 'fr', 'fra']);

// Identique au raccourci du panier : /^750[0-2]\d$/
const PARIS_POSTAL = /^750[0-2]\d$/;

const HANDOVER_LAT = 48.8534;
const HANDOVER_LNG = 2.3488;
const HANDOVER_RADIUS_KM = 7;
const GEOCODE_TIMEOUT_MS = 2500;

function httpError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function normalizeCountry(country) {
  if (country == null || country === '') return 'France';
  if (typeof country !== 'string') throw httpError('Pays de livraison invalide', 400);
  const trimmed = country.trim();
  if (!trimmed) return 'France';
  if (!ALLOWED_COUNTRIES.has(trimmed.toLowerCase())) {
    throw httpError('Pays de livraison non pris en charge', 400);
  }
  return 'France';
}

function itemWeightGrams(product) {
  if (!product || typeof product !== 'object') return 0;
  for (const key of ['weight_grams', 'weight']) {
    if (product[key] == null || product[key] === '') continue;
    const n = Number(product[key]);
    if (!Number.isFinite(n) || n < 0) {
      throw httpError('Poids article invalide', 400);
    }
    return n;
  }
  return 0;
}

function totalWeightGrams(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw httpError('Panier vide', 400);
  }
  let total = 0;
  for (const item of items) {
    const qty = Number(item && item.qty);
    if (!Number.isInteger(qty) || qty < 1) {
      throw httpError('Quantité invalide pour un article du panier', 400);
    }
    const weight = item.weight_grams != null ? Number(item.weight_grams) : itemWeightGrams(item.product || item);
    if (!Number.isFinite(weight) || weight < 0) {
      throw httpError('Poids article invalide', 400);
    }
    total += weight * qty;
  }
  if (!Number.isFinite(total) || total < 0) {
    throw httpError('Poids de la commande invalide', 400);
  }
  return total;
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function isParisPostal(postal) {
  return PARIS_POSTAL.test(String(postal || '').trim());
}

async function isHandoverEligible({ postal_code, address, city, fetchImpl }) {
  if (isParisPostal(postal_code)) return true;
  const fetchFn = fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') return false;
  const q = [address, postal_code, city].filter(Boolean).join(' ').trim();
  if (!q) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), GEOCODE_TIMEOUT_MS);
  try {
    const resp = await fetchFn(
      `https://api-adresse.data.gouv.fr/search/?q=${encodeURIComponent(q)}&limit=1`,
      { signal: ctrl.signal }
    );
    if (!resp || !resp.ok) return false;
    const data = await resp.json();
    if (!data.features || !data.features.length) return false;
    const coords = data.features[0].geometry && data.features[0].geometry.coordinates;
    if (!coords || coords.length < 2) return false;
    const [lng, lat] = coords;
    return haversineKm(lat, lng, HANDOVER_LAT, HANDOVER_LNG) <= HANDOVER_RADIUS_KM;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function computeDeliveryFee({ type, country, postal_code, address, city, items, relay_point, productsTotal, fetchImpl }) {
  if (typeof type !== 'string' || !DELIVERY_TYPES.includes(type)) {
    throw httpError('Mode de livraison invalide', 400);
  }
  normalizeCountry(country);

  // Le contenu réel (produits lus en base, quantités, poids) est exigé.
  // productsTotal est accepté pour rester aligné avec le panier, mais la
  // grille publiée n'offre pas la livraison au-delà d'un montant : on ne
  // l'utilise pas pour annuler les frais.
  if (productsTotal != null && !Number.isFinite(Number(productsTotal))) {
    throw httpError('Total articles invalide', 400);
  }
  const weight = totalWeightGrams(items);
  if (!Number.isFinite(weight)) throw httpError('Poids de la commande invalide', 400);

  if (type === 'relay') {
    if (typeof relay_point !== 'string' || !relay_point.trim()) {
      throw httpError('Point relais requis', 400);
    }
    if (relay_point.trim().length > 300) {
      throw httpError('Point relais trop long', 400);
    }
  }

  if (type === 'handover') {
    const ok = await isHandoverEligible({ postal_code, address, city, fetchImpl });
    if (!ok) throw httpError('Remise en main propre non disponible pour cette adresse', 400);
    return DELIVERY_FEES.handover;
  }

  return DELIVERY_FEES[type];
}

module.exports = {
  DELIVERY_TYPES,
  DELIVERY_FEES,
  normalizeCountry,
  itemWeightGrams,
  totalWeightGrams,
  isParisPostal,
  computeDeliveryFee,
};
