import { BlogError, normalize } from '../blog/validation.js';

export const statuses = ['draft', 'published', 'archived'];
export const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const textLimits = { title: 180, abstract: 1200, description: 16000, publicationName: 200 };
const optional = { doi: '', pdfUrl: '', keywords: [], displayOrder: 0, featured: false };

export function invalid(field, message) {
  throw new BlogError(422, 'INVALID_SCIENTIFIC_ARTICLE', 'Check the article fields.', { [field]: message });
}

function allow(body, keys, field = 'body') {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      !Object.keys(body).length || Object.keys(body).some((key) => !keys.includes(key))) {
    invalid(field, 'Send only supported fields.');
  }
}

function text(value, field, max, required = false) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim()) ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value) ||
      (!['description', 'abstract'].includes(field) && /[\r\n\t]/u.test(value))) invalid(field, `Enter text within ${max} characters.`);
  return value.trim().normalize('NFC');
}

export function areaKey(label) {
  return label.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase().normalize('NFKC');
}

function https(value, field, required) {
  const raw = text(value, field, 2048, required);
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (/^https:\/\//i.test(raw) && url.protocol === 'https:' && !url.username && !url.password && !/[\s\\]/u.test(raw)) return url.href;
  } catch {
    // Report a field error for malformed URLs.
  }
  invalid(field, 'Enter an HTTPS URL without credentials.');
}

function date(value) {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) invalid('publicationDate', 'Enter a valid date.');
  const day = new Date(value + 'T00:00:00.000Z');
  if (!Number.isFinite(+day) || day.toISOString().slice(0, 10) !== value) invalid('publicationDate', 'Enter a valid calendar date.');
  return value;
}

function list(value, field, limit, required = false) {
  if (!Array.isArray(value) || value.length > limit || (required && !value.length)) invalid(field, `Enter ${required ? 'one to ' : 'up to '}${limit} entries.`);
  return value.map((item) => text(item, field, 120, true));
}

function doi(value) {
  const identifier = text(value, 'doi', 300).replace(/^https:\/\/doi\.org\//i, '');
  if (identifier && !/^10\.\d{4,9}\/[\p{L}\p{N}._;()/:+-]+$/iu.test(identifier)) invalid('doi', 'Enter a DOI such as 10.1234/example.');
  if (!identifier && value.trim()) invalid('doi', 'Enter a DOI identifier after doi.org/.');
  return identifier;
}

export function readArticle(body, previous) {
  allow(body, [...Object.keys(textLimits), ...Object.keys(optional).filter((key) => key !== 'featured' || previous),
    'authors', 'publicationDate', 'researchArea', 'paperUrl', 'cover', ...(!previous ? ['slug'] : [])]);
  const input = { ...optional, ...previous, ...body };
  const fields = Object.fromEntries(Object.entries(textLimits).map(([key, limit]) => [key, text(input[key], key, limit, true)]));
  const label = Object.hasOwn(body, 'researchArea') || !previous ? text(input.researchArea, 'researchArea', 100, true) : previous.researchArea.label;
  const slug = previous?.slug ?? text(body.slug ?? fields.title.normalize('NFKD').toLowerCase().replace(/\p{Mark}/gu, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 100).replace(/-$/, ''), 'slug', 100, true);
  if (!slugPattern.test(slug)) invalid('slug', 'Use lowercase letters, digits, and hyphens.');
  if (typeof input.featured !== 'boolean') invalid('featured', 'Choose whether the article is featured.');
  if (!Number.isSafeInteger(input.displayOrder) || Math.abs(input.displayOrder) > 1_000_000) invalid('displayOrder', 'Enter a whole number between -1000000 and 1000000.');
  return { ...fields, slug, authors: list(input.authors, 'authors', 40, true), publicationDate: date(input.publicationDate),
    doi: doi(input.doi), researchArea: { label, key: areaKey(label) }, keywords: [...new Set(list(input.keywords, 'keywords', 24))],
    paperUrl: https(input.paperUrl, 'paperUrl', true), pdfUrl: https(input.pdfUrl, 'pdfUrl', false),
    featured: input.featured, displayOrder: input.displayOrder };
}

export function coverInput(value) {
  if (value === null) return null;
  allow(value, ['assetId', 'altText'], 'cover');
  if (typeof value.assetId !== 'string' || !/^[\da-f]{24}$/i.test(value.assetId)) invalid('cover', 'Select an uploaded cover.');
  return { assetId: value.assetId, altText: text(value.altText ?? '', 'cover', 180) };
}

export function readStatus(body, previous) {
  allow(body, ['status']);
  if (!statuses.includes(body.status)) invalid('status', 'Choose draft, published, or archived.');
  if (previous === 'archived' && body.status === 'published') invalid('status', 'Return the archived article to draft before publishing.');
  return body.status;
}

export function searchText(record) {
  return normalize([record.title, record.abstract, record.description, record.publicationName, ...record.authors,
    record.doi, record.researchArea.label, ...record.keywords].join(' '));
}

export function readList(query, owner) {
  const { q = '', status = '', researchArea = '', page = '1', limit = owner ? '12' : '6', ...extra } = query;
  if (Object.keys(extra).length || (!owner && (Object.hasOwn(query, 'q') || Object.hasOwn(query, 'status')))) invalid('query', 'Unsupported list parameter.');
  if (status !== '' && !statuses.includes(status)) invalid('status', 'Choose a valid status.');
  const number = (value, field, max) => {
    if (typeof value !== 'string' || !/^[1-9]\d{0,4}$/.test(value) || Number(value) > max) invalid(field, `Use a number from 1 to ${max}.`);
    return Number(value);
  };
  return { q: normalize(text(q, 'q', 120)), status, researchArea: areaKey(text(researchArea, 'researchArea', 200)),
    page: number(page, 'page', 10000), limit: number(limit, 'limit', 50) };
}
