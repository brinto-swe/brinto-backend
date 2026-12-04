import { BlogError, normalize } from '../blog/validation.js';

export const statuses = ['draft', 'published', 'archived'];
const limits = { company: 120, position: 120, employmentType: 60, location: 120, description: 5000 };
const defaults = { location: '', endDate: null, current: false, technologies: [], displayOrder: 0 };

export function invalid(field, message) {
  throw new BlogError(422, 'INVALID_EXPERIENCE', 'Check the experience fields.', { [field]: message });
}

function allow(body, keys) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      !Object.keys(body).length || Object.keys(body).some((key) => !keys.includes(key))) {
    invalid('body', 'Send only supported fields.');
  }
}

function text(value, field, limit, required = false) {
  if (typeof value !== 'string' || value.length > limit || (required && !value.trim()) ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value) ||
      (field !== 'description' && /[\r\n\t]/u.test(value))) invalid(field, `Enter text within ${limit} characters.`);
  return value.trim().normalize('NFC');
}

function month(value, field) {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-(?:0[1-9]|1[0-2])$/.test(value)) invalid(field, 'Use a valid year and month.');
  return value;
}

export function readExperience(body, previous = defaults) {
  allow(body, [...Object.keys(limits), 'startDate', ...Object.keys(defaults)]);
  const data = { ...previous, ...body };
  const fields = Object.fromEntries(Object.entries(limits).map(([key, limit]) =>
    [key, text(data[key], key, limit, key !== 'location')]));
  const startDate = month(data.startDate, 'startDate');
  const endDate = data.endDate === null ? null : month(data.endDate, 'endDate');
  if (typeof data.current !== 'boolean') invalid('current', 'Choose whether the role is current.');
  if (data.current && endDate !== null) invalid('endDate', 'A current role cannot have an end date.');
  if (endDate !== null && endDate < startDate) invalid('endDate', 'End month cannot precede start month.');
  if (!Array.isArray(data.technologies) || data.technologies.length > 24) invalid('technologies', 'Use up to 24 technologies.');
  const technologies = [...new Set(data.technologies.map((value) => text(value, 'technologies', 60, true)))];
  if (!Number.isSafeInteger(data.displayOrder) || Math.abs(data.displayOrder) > 1_000_000) {
    invalid('displayOrder', 'Enter a whole number between -1000000 and 1000000.');
  }
  return { ...fields, startDate, endDate, current: data.current, technologies, displayOrder: data.displayOrder };
}

export function requirePublishable(record) {
  if (!record.current && record.endDate === null) invalid('endDate', 'Set an end month before publishing a completed role.');
}

export function readStatus(body, previous) {
  allow(body, ['status']);
  if (!statuses.includes(body.status)) invalid('status', 'Choose draft, published, or archived.');
  if (previous.status === 'archived' && body.status === 'published') invalid('status', 'Return the archived record to draft before publishing.');
  if (body.status === 'published') requirePublishable(previous);
  return body.status;
}

export function experienceSearch(record) {
  return normalize([record.company, record.position, record.employmentType, record.location,
    record.description, ...record.technologies].join(' '));
}

export function readList({ q = '', status = '', employmentType = '', page = '1', limit = '12', ...extra }) {
  if (Object.keys(extra).length) invalid('query', 'Unsupported list parameter.');
  const search = normalize(text(q, 'q', 100));
  if (status !== '' && !statuses.includes(status)) invalid('status', 'Choose a valid status.');
  const type = text(employmentType, 'employmentType', 60);
  const number = (value, field, max) => {
    if (typeof value !== 'string' || !/^[1-9]\d{0,4}$/.test(value) || Number(value) > max) invalid(field, `Use a number from 1 to ${max}.`);
    return Number(value);
  };
  return { search, status, type, page: number(page, 'page', 10000), limit: number(limit, 'limit', 50) };
}
