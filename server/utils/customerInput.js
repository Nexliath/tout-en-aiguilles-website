'use strict';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const POSTAL_RE = /^\d{5}$/;
const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,39}$/;
const PROMO_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

function bad(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function asTrimmedString(value, { required, max, label }) {
  if (value == null || value === '') {
    if (required) throw bad(`${label} est requis`);
    return '';
  }
  if (typeof value !== 'string') throw bad(`${label} est invalide`);
  const trimmed = value.trim();
  if (required && !trimmed) throw bad(`${label} est requis`);
  if (trimmed.length > max) throw bad(`${label} est trop long (maximum ${max} caractères)`);
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(trimmed)) throw bad(`${label} est invalide`);
  return trimmed;
}

function validateCustomer(customer) {
  if (!customer || typeof customer !== 'object' || Array.isArray(customer)) {
    throw bad('Informations client manquantes');
  }
  const email = asTrimmedString(customer.email, { required: true, max: 254, label: "L'email" });
  if (!EMAIL_RE.test(email)) throw bad("L'email est invalide");
  const first_name = asTrimmedString(customer.first_name, { required: true, max: 80, label: 'Le prénom' });
  const last_name = asTrimmedString(customer.last_name, { required: true, max: 80, label: 'Le nom' });
  const address = asTrimmedString(customer.address, { required: true, max: 200, label: "L'adresse" });
  const city = asTrimmedString(customer.city, { required: true, max: 80, label: 'La ville' });
  const postal_code = asTrimmedString(customer.postal_code, { required: true, max: 12, label: 'Le code postal' });
  if (!POSTAL_RE.test(postal_code)) throw bad('Le code postal est invalide');

  let country = 'France';
  if (customer.country != null && customer.country !== '') {
    country = asTrimmedString(customer.country, { required: true, max: 56, label: 'Le pays' });
  }

  const notes = asTrimmedString(customer.notes, { required: false, max: 1000, label: 'La note' });

  let user_id = null;
  if (customer.user_id != null && customer.user_id !== '') {
    const n = Number(customer.user_id);
    if (!Number.isInteger(n) || n < 1) throw bad('Identifiant client invalide');
    user_id = n;
  }

  return { email, first_name, last_name, address, city, postal_code, country, notes, user_id };
}

function validateGiftMessage(value) {
  return asTrimmedString(value, { required: false, max: 500, label: 'Le message cadeau' });
}

function validatePromoCodeInput(code) {
  if (code == null || code === '') return null;
  if (typeof code !== 'string') throw bad('Code promo invalide');
  const trimmed = code.trim();
  if (!trimmed) return null;
  if (!PROMO_RE.test(trimmed)) throw bad('Code promo invalide');
  return trimmed;
}

function validateRegister({ email, password, first_name, last_name, username }) {
  const emailClean = asTrimmedString(email, { required: true, max: 254, label: "L'email" });
  if (!EMAIL_RE.test(emailClean)) throw bad("L'email est invalide");
  if (typeof password !== 'string' || !password) throw bad('Le mot de passe est requis');
  if (password.length < 8) throw bad('Le mot de passe doit faire au moins 8 caractères');
  if (password.length > 128) throw bad('Le mot de passe est trop long');
  if (!/[A-Z]/.test(password) || !/[0-9]/.test(password) || !/[^A-Za-z0-9]/.test(password)) {
    throw bad('Le mot de passe doit contenir au moins une majuscule, un chiffre et un caractère spécial');
  }
  const first = asTrimmedString(first_name, { required: true, max: 80, label: 'Le prénom' });
  const last = asTrimmedString(last_name, { required: true, max: 80, label: 'Le nom' });
  let usernameClean = null;
  if (username != null && !(typeof username === 'string' && username.trim() === '')) {
    if (typeof username !== 'string') throw bad('Le pseudo est invalide');
    usernameClean = username.trim();
    if (!USERNAME_RE.test(usernameClean)) throw bad('Le pseudo est invalide');
  }
  return { email: emailClean, password, first_name: first, last_name: last, username: usernameClean };
}

module.exports = {
  validateCustomer,
  validateGiftMessage,
  validatePromoCodeInput,
  validateRegister,
};
