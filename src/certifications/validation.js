import { BlogError, normalize } from '../blog/validation.js';
import { safeProjectUrl } from '../projects/validation.js';

export const categories = ['cloud', 'data', 'web-development', 'ai-ml', 'programming', 'cybersecurity', 'tools', 'other'];
export const statuses = ['draft', 'published', 'archived'];
export const maxDisplayOrder = 1_000_000;
export const isObjectId = (value) => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value);

export function invalid(field, message) {
  throw new BlogError(422, 'INVALID_CERTIFICATION', 'Invalid certificate', { [field]: message });
}

function object(value, field, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(field, 'Expected an object.');
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) invalid(field === 'certificate' ? key : `${field}.${key}`, 'This field cannot be set.');
  }
}

function text(value, field, max, required = false) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
    invalid(field, required ? `Enter nonblank text up to ${max} characters.` : `Enter text up to ${max} characters.`);
  }
  return value.trim();
}

function flag(value, field) {
  if (typeof value !== 'boolean') invalid(field, 'Expected a boolean.');
  return value;
}

function date(value, field) {
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) {
    invalid(field, 'Use a valid YYYY-MM-DD date.');
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    invalid(field, 'Use a valid calendar date.');
  }
  return value;
}

function image(value) {
  if (value === null) return null;
  object(value, 'image', ['assetId', 'altText']);
  if (!isObjectId(value.assetId)) invalid('image.assetId', 'Choose a valid certificate image asset.');
  return { assetId: value.assetId.toLowerCase(), altText: text(Object.hasOwn(value, 'altText') ? value.altText : '', 'image.altText', 500) };
}

export function safeVerificationUrl(value) {
  return safeProjectUrl(value) && !/^https?:\/\/[^/?#]*@/i.test(value);
}

const fields = {
  title: (value) => text(value, 'title', 200, true),
  issuer: (value) => text(value, 'issuer', 200, true),
  description: (value) => text(value, 'description', 8000),
  category(value) {
    if (value === null || value === '') return null;
    if (!categories.includes(value)) invalid('category', 'Choose a supported category.');
    return value;
  },
  issueDate: (value) => date(value, 'issueDate'),
  expirationDate: (value) => date(value, 'expirationDate'),
  credentialId: (value) => text(value, 'credentialId', 200),
  showCredentialId: (value) => flag(value, 'showCredentialId'),
  verificationUrl(value) {
    const url = text(value, 'verificationUrl', 2048);
    if (url && !safeVerificationUrl(url)) invalid('verificationUrl', 'Use an absolute HTTP or HTTPS URL without embedded credentials.');
    return url;
  },
  image,
  featured: (value) => flag(value, 'featured'),
  displayOrder(value) {
    if (!Number.isSafeInteger(value) || Math.abs(value) > maxDisplayOrder) {
      invalid('displayOrder', `Enter an integer from -${maxDisplayOrder} to ${maxDisplayOrder}.`);
    }
    return value;
  },
};

function checkDates({ issueDate, expirationDate }) {
  const start = date(issueDate ?? null, 'issueDate');
  const end = date(expirationDate ?? null, 'expirationDate');
  if (start && end && end < start) invalid('expirationDate', 'Expiration cannot precede the issue date.');
}

export function readCertificate(body, previous) {
  object(body, 'certificate', Object.keys(fields));
  if (!Object.keys(body).length) invalid('certificate', 'Provide at least one field.');
  const changes = Object.fromEntries(
    Object.keys(fields).filter((field) => Object.hasOwn(body, field)).map((field) => [field, fields[field](body[field])]),
  );
  const next = { ...previous, ...changes };
  fields.title(next.title);
  fields.issuer(next.issuer);
  checkDates(next);
  return changes;
}

export function readStatus(body) {
  object(body, 'certificate', ['status']);
  if (!statuses.includes(body.status)) invalid('status', 'Choose draft, published, or archived.');
  return body.status;
}

export function requirePublishable(certificate) {
  fields.title(certificate.title);
  fields.issuer(certificate.issuer);
  if (!categories.includes(certificate.category)) invalid('category', 'Choose a category before publishing.');
  checkDates(certificate);
}

export function readQuery(query, owner) {
  const allowed = ['category', 'page', 'limit', ...(owner ? ['q', 'status'] : [])];
  const bad = (field, message) => { throw new BlogError(400, 'INVALID_REQUEST', 'Invalid certificate filters or pagination', { [field]: message }); };
  for (const key of Object.keys(query)) if (!allowed.includes(key)) bad(key, 'Unsupported filter.');
  const { category, status, q = '' } = query;
  if (category !== undefined && !categories.includes(category)) bad('category', 'Choose a supported category.');
  if (status !== undefined && !statuses.includes(status)) bad('status', 'Choose a supported status.');
  if (typeof q !== 'string' || q.length > 200) bad('q', 'Enter search text up to 200 characters.');
  const words = [...new Set(normalize(q).trim().split(/\s+/u).filter(Boolean))];
  if (words.length > 16) bad('q', 'Enter no more than 16 search terms.');
  function integer(field, fallback, max) {
    const value = query[field];
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !/^[1-9]\d{0,4}$/.test(value) || Number(value) > max) {
      bad(field, `Enter a positive integer up to ${max}.`);
    }
    return Number(value);
  }
  return { category, status, words, page: integer('page', 1, 10000), limit: integer('limit', owner ? 5 : 12, 50) };
}
