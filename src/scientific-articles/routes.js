import { Router } from 'express';
import { MongoServerError, ObjectId } from 'mongodb';
import { BlogError, readId } from '../blog/validation.js';
import { hasSlugIndex } from './indexes.js';
import { coverInput, invalid, readArticle, readList, readStatus, searchText, slugPattern, statuses } from './validation.js';

const summary = ['title', 'slug', 'abstract', 'publicationName', 'authors', 'publicationDate', 'doi', 'researchArea', 'keywords', 'cover', 'featured', 'displayOrder'];
const detail = [...summary, 'description', 'paperUrl', 'pdfUrl'];
const sort = { displayOrder: 1, featured: -1, publicationDate: -1, _id: 1 };
const published = { status: 'published' };
const changed = () => new BlogError(409, 'SCIENTIFIC_ARTICLE_CHANGED', 'This article changed. Reload it and try again.');
const missing = () => new BlogError(404, 'SCIENTIFIC_ARTICLE_NOT_FOUND', 'Scientific article not found.');
const version = (record) => `"${record.version}"`;

function fieldsFor(fields) {
  return Object.fromEntries(fields.map((key) => [key, 1]));
}

function view(record, owner, full = false) {
  const fields = Object.fromEntries((owner || full ? detail : summary).map((key) => [key, record[key]]));
  if (fields.cover && !owner) {
    const { imageUrl, width, height, altText } = fields.cover;
    fields.cover = { imageUrl, width, height, altText };
  }
  return owner ? { id: record._id.toHexString(), ...fields, status: record.status, version: record.version,
    createdAt: record.createdAt, updatedAt: record.updatedAt } : fields;
}

async function resolveCover(value, assets, ownerId) {
  const input = coverInput(value);
  if (!input) return null;
  const asset = await assets?.findOne({ _id: new ObjectId(input.assetId), ownerId, purpose: 'scientific-article-cover' });
  if (!asset) invalid('cover', 'Select an article cover uploaded by the owner.');
  const { imageUrl, width, height, mimeType, fileSize } = asset;
  if (typeof imageUrl !== 'string' || !/^https:\/\/i\.ibb\.co\/[\w-]+\/[\w.-]+$/.test(imageUrl) ||
      ['.', '..'].includes(imageUrl.split('/').at(-1)) || !['image/jpeg', 'image/png', 'image/webp'].includes(mimeType) ||
      ![width, height, fileSize].every((value) => Number.isSafeInteger(value) && value > 0) ||
      width > 6000 || height > 6000 || width * height > 20_000_000 || fileSize > 8 * 1024 * 1024) invalid('cover', 'Select a valid uploaded image.');
  return { ...input, imageUrl, width, height, mimeType, fileSize };
}

async function listing(collection, request, owner) {
  const { q, status, researchArea, page, limit } = readList(request.query, owner);
  const filter = { ...(owner ? status && { status } : published), ...(researchArea && { 'researchArea.key': researchArea }),
    ...(q && { $and: [...new Set(q.split(/\s+/u))].map((word) => ({ searchText: { $regex: word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') } })) }) };
  const [docs, total, areas, groups] = await Promise.all([
    collection.find(filter, owner ? {} : { projection: fieldsFor(summary) }).sort(sort).skip((page - 1) * limit).limit(limit).toArray(),
    collection.countDocuments(filter),
    collection.aggregate([
      { $match: owner ? {} : published },
      { $sort: sort },
      { $group: { _id: '$researchArea.key', label: { $first: '$researchArea.label' } } },
      { $sort: { label: 1, _id: 1 } },
    ]).toArray(),
    owner ? collection.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]).toArray() : null,
  ]);
  const researchAreas = areas.filter(({ _id }) => typeof _id === 'string' && _id).map(({ _id, label }) => ({ key: _id, label }));
  const result = { items: docs.map((record) => view(record, owner)), total, page, limit, researchAreas };
  if (!owner) return { ...result, uniqueResearchAreaCount: researchAreas.length };
  const countsByStatus = Object.fromEntries(statuses.map((key) => [key, 0]));
  for (const { _id, count } of groups) if (Object.hasOwn(countsByStatus, _id)) countsByStatus[_id] = count;
  return { ...result, countsByStatus };
}

export function scientificArticleRoutes(collection, { owner = false, assets } = {}) {
  const router = Router();
  router.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    if (!collection) throw new BlogError(503, 'SCIENTIFIC_ARTICLES_UNAVAILABLE', 'Scientific articles are unavailable.');
    next();
  });
  router.get('/', async (request, response) => response.json(await listing(collection, request, owner)));
  if (!owner) {
    router.get('/:slug', async (request, response) => {
      const { slug } = request.params;
      if (slug.length > 100 || !slugPattern.test(slug)) throw missing();
      const record = await collection.findOne({ slug, ...published }, { projection: fieldsFor(detail), collation: { locale: 'simple' } });
      if (!record) throw missing();
      response.json({ item: view(record, false, true) });
    });
    return router;
  }

  const send = (response, record, code = 200) => response.set('ETag', version(record)).status(code).json({ item: view(record, true) });
  async function find(request) {
    const record = await collection.findOne({ _id: readId(request.params.id) });
    if (!record) throw missing();
    if (request.method !== 'GET') {
      const match = request.get('If-Match');
      if (match === undefined) throw new BlogError(428, 'VERSION_REQUIRED', 'Reload this article before editing.');
      if (match !== version(record)) throw changed();
    }
    return record;
  }
  async function update(response, previous, changes) {
    const record = await collection.findOneAndUpdate({ _id: previous._id, version: previous.version },
      { $set: { ...changes, updatedAt: new Date() }, $inc: { version: 1 } }, { returnDocument: 'after' });
    if (!record) throw changed();
    return send(response, record);
  }
  router.get('/:id', async (request, response) => send(response, await find(request)));
  router.post('/', async (request, response) => {
    const fields = readArticle(request.body);
    if (!await hasSlugIndex(collection)) throw new BlogError(503, 'SCIENTIFIC_ARTICLE_INDEX_REQUIRED', 'Article creation requires the scientific articles slug index.');
    const cover = await resolveCover(request.body.cover ?? null, assets, response.locals.owner.id);
    const now = new Date();
    const record = { _id: new ObjectId(), ...fields, cover, status: 'draft', version: 1,
      searchText: searchText(fields), createdAt: now, updatedAt: now };
    try {
      await collection.insertOne(record);
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000 && error.keyPattern?.slug === 1) {
        throw new BlogError(409, 'SCIENTIFIC_ARTICLE_SLUG_TAKEN', 'That slug is already in use.', { slug: 'Choose a different slug.' });
      }
      throw error;
    }
    return send(response, record, 201);
  });
  router.patch('/:id', async (request, response) => {
    const previous = await find(request);
    const fields = readArticle(request.body, previous);
    if (Object.hasOwn(request.body, 'cover')) fields.cover = await resolveCover(request.body.cover, assets, response.locals.owner.id);
    return update(response, previous, { ...fields, searchText: searchText(fields) });
  });
  router.patch('/:id/status', async (request, response) => {
    const previous = await find(request);
    return update(response, previous, { status: readStatus(request.body, previous.status) });
  });
  router.delete('/:id', async (request, response) => {
    const previous = await find(request);
    if (!(await collection.deleteOne({ _id: previous._id, version: previous.version })).deletedCount) throw changed();
    return response.status(204).end();
  });
  return router;
}
