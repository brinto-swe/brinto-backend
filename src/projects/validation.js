import { BlogError, normalize } from '../blog/validation.js';

export const categories = ['web', 'ai', 'full-stack', 'academic'];
export const statuses = ['draft', 'published', 'archived'];
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const assetIdPattern = /^[a-f\d]{24}$/;

export function invalid(path, message) {
  throw new BlogError(422, 'INVALID_PROJECT', 'Invalid project', { [path]: message });
}

function object(value, path, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key))) {
    invalid(path, 'Contains invalid or unsupported fields.');
  }
}

function text(value, path, max, required = false) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
    invalid(path, required ? `Enter nonblank text up to ${max} characters.` : `Enter text up to ${max} characters.`);
  }
  return value.trim();
}

function integer(value, path, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) invalid(path, `Enter an integer from ${min} to ${max}.`);
  return value;
}

function array(value, path, max, convert) {
  if (!Array.isArray(value) || value.length > max) invalid(path, `Enter at most ${max} items.`);
  return value.map((entry, index) => convert(entry, `${path}.${index}`));
}

export function safeProjectUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\\u0000-\u001f\u007f]/u.test(value) ||
      !/^https?:\/\/[^/]/i.test(value)) return false;
  const url = URL.parse(value);
  return !!url?.hostname && !url.username && !url.password;
}

function link(value, path) {
  object(value, path, ['label', 'url']);
  const label = text(value.label, `${path}.label`, 60, true);
  const url = text(value.url, `${path}.url`, 2048, true);
  if (!safeProjectUrl(url)) invalid(`${path}.url`, 'Use a valid HTTP or HTTPS address.');
  return { label, url };
}

function image(value) {
  if (value === null) return null;
  object(value, 'image', ['src', 'width', 'height', 'alt', 'crop', 'asset']);
  const src = text(value.src, 'image.src', 2048, true);
  const width = integer(value.width, 'image.width', 1, 10000);
  const height = integer(value.height, 'image.height', 1, 10000);
  const result = { src, width, height, alt: text(value.alt, 'image.alt', 500) };
  if (Object.hasOwn(value, 'asset')) {
    object(value.asset, 'image.asset', ['assetId', 'mimeType', 'fileSize']);
    const { assetId, mimeType, fileSize } = value.asset;
    if (typeof assetId !== 'string' || !assetIdPattern.test(assetId)) invalid('image.asset.assetId', 'Invalid upload asset ID.');
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mimeType)) invalid('image.asset.mimeType', 'Unsupported image type.');
    if (!/^https:\/\/i\.ibb\.co\/[\w-]+\/[\w.-]+$/.test(src)) invalid('image.src', 'Use the URL returned by the uploader.');
    if (Object.hasOwn(value, 'crop')) invalid('image.crop', 'Crops are supported for bundled images.');
    result.asset = { assetId, mimeType, fileSize: integer(fileSize, 'image.asset.fileSize', 1, 8 * 1024 * 1024) };
  } else {
    if (src !== '/project-reference.png') invalid('image.src', 'Use the bundled project image or upload a file.');
    if (Object.hasOwn(value, 'crop')) {
      const { crop } = value;
      object(crop, 'image.crop', ['x', 'y', 'width', 'height']);
      const x = integer(crop.x, 'image.crop.x', 0, width - 1);
      const y = integer(crop.y, 'image.crop.y', 0, height - 1);
      result.crop = { x, y, width: integer(crop.width, 'image.crop.width', 1, width - x),
        height: integer(crop.height, 'image.crop.height', 1, height - y) };
    }
  }
  return result;
}

const defaults = { title: '', shortDescription: '', description: '', categories: [], technologies: [], image: null,
  links: [], displayOrder: 0, featured: false };
const read = {
  title: (value) => text(value, 'title', 200),
  shortDescription: (value) => text(value, 'shortDescription', 500),
  description: (value) => text(value, 'description', 16000),
  categories: (value) => array(value, 'categories', categories.length, (key, path) => {
    if (!categories.includes(key)) invalid(path, 'Choose a supported category.');
    return key;
  }),
  technologies: (value) => array(value, 'technologies', 30, (item, path) => text(item, path, 60, true)),
  links: (value) => array(value, 'links', 20, link),
  image,
  displayOrder: (value) => integer(value, 'displayOrder', -1000000, 1000000),
  featured(value) {
    if (typeof value !== 'boolean') invalid('featured', 'Expected a boolean.');
    return value;
  },
};

export function readProject(body, previous) {
  object(body, 'project', [...Object.keys(read), ...(!previous ? ['slug'] : [])]);
  if (!Object.keys(body).length) invalid('project', 'Provide at least one field.');
  const project = Object.fromEntries(Object.entries(read).map(([key, convert]) => [
    key, Object.hasOwn(body, key) ? convert(body[key]) : (previous ?? defaults)[key],
  ]));
  for (const field of ['categories', 'technologies']) {
    if (new Set(project[field].map(normalize)).size !== project[field].length) invalid(field, 'Entries must be unique.');
  }
  if (!previous) {
    const slug = Object.hasOwn(body, 'slug') ? text(body.slug, 'slug', 100) :
      project.title.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 100).replace(/-$/, '');
    if (!slugPattern.test(slug)) invalid('slug', 'Use lowercase letters, numbers, and hyphens.');
    project.slug = slug;
  }
  return project;
}

export function projectStatus(body) {
  object(body, 'project', ['status']);
  if (!statuses.includes(body.status)) invalid('status', 'Choose a supported status.');
  return body.status;
}

export function requirePublishable(project) {
  for (const field of ['title', 'shortDescription']) {
    if (!project[field]) invalid(field, 'Required for publication.');
  }
  if (!project.categories.length) invalid('categories', 'Choose at least one category.');
}

export function readProjectQuery(query, admin) {
  const bad = () => { throw new BlogError(400, 'INVALID_REQUEST', 'Invalid project filters or pagination'); };
  const keys = ['category', 'page', 'limit', ...(admin ? ['q', 'status'] : [])];
  if (Object.keys(query).some((key) => !keys.includes(key))) bad();
  const { category, q = '', status } = query;
  if (category !== undefined && !categories.includes(category)) bad();
  if (status !== undefined && !statuses.includes(status)) bad();
  if (typeof q !== 'string' || q.length > 200) bad();
  function paging(value, fallback, max) {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !/^[1-9]\d{0,4}$/.test(value) || Number(value) > max) bad();
    return Number(value);
  }
  const words = [...new Set(normalize(q).trim().split(/\s+/u).filter(Boolean))];
  if (words.length > 16) bad();
  return { category, status, words, page: paging(query.page, 1, 10000), limit: paging(query.limit, admin ? 5 : 12, 50) };
}
