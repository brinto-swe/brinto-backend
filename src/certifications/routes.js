import { createHash } from 'node:crypto';
import { Router } from 'express';
import { MongoServerError, ObjectId } from 'mongodb';
import { BlogError, normalize } from '../blog/validation.js';
import { invalid, isObjectId, maxDisplayOrder, readCertificate, readQuery, readStatus, requirePublishable, safeVerificationUrl } from './validation.js';

const summaryFields = ['title', 'issuer', 'category', 'issueDate', 'expirationDate', 'displayOrder', 'featured'];
const publicImageFields = ['imageUrl', 'width', 'height', 'mimeType', 'altText'];
const ownerImageFields = [...publicImageFields, 'assetId', 'fileSize'];
const publicDetailFields = ['description', 'verificationUrl', 'credentialId', 'showCredentialId'];
const ownerFields = [...summaryFields, ...publicDetailFields, 'status', 'createdAt', 'updatedAt'];
const projection = (fields) => Object.fromEntries(fields.map((field) => [field, 1]));
const summaryProjection = projection([...summaryFields, ...publicImageFields.map((field) => `image.${field}`)]);
const detailProjection = { ...summaryProjection, ...projection(publicDetailFields) };
const ownerProjection = projection([...ownerFields, ...ownerImageFields.map((field) => `image.${field}`)]);
const publicFilter = { status: 'published' };
const publicSort = { displayOrder: 1, featured: -1, _id: 1 };
const ownerSort = { updatedAt: -1, _id: -1 };
const missing = () => new BlogError(404, 'CERTIFICATION_NOT_FOUND', 'Certificate not found');
const changed = () => new BlogError(409, 'CERTIFICATION_CHANGED', 'The certificate changed. Reload it and try again.');
const duplicate = () => new BlogError(409, 'CERTIFICATION_REQUEST_CONFLICT', 'This idempotency key was already used for a different request.');

function pick(doc, fields) {
  return Object.fromEntries(fields.filter((field) => doc[field] !== undefined).map((field) => [field, doc[field]]));
}

function present(doc, { owner = false, detail = false } = {}) {
  const item = {
    id: doc._id.toHexString(),
    ...pick(doc, owner ? ownerFields : summaryFields),
    image: doc.image ? pick(doc.image, owner ? ownerImageFields : publicImageFields) : null,
  };
  if (detail && !owner) {
    item.description = doc.description ?? '';
    if (safeVerificationUrl(doc.verificationUrl)) item.verificationUrl = doc.verificationUrl;
    if (doc.showCredentialId === true && doc.credentialId) item.credentialId = doc.credentialId;
  }
  return item;
}

function recordId(value, owner) {
  if (!isObjectId(value)) {
    if (!owner) throw missing();
    throw new BlogError(400, 'INVALID_ID', 'Invalid certificate ID', { id: 'Use a MongoDB ObjectId.' });
  }
  return new ObjectId(value);
}

async function resolveImage(input, assets, ownerId) {
  if (input === null) return null;
  if (!assets) throw new BlogError(503, 'UPLOAD_UNAVAILABLE', 'Certificate uploads are unavailable.');
  const asset = await assets.findOne({
    _id: new ObjectId(input.assetId), ownerId, purpose: 'certification-thumbnail',
  });
  if (!asset) invalid('image.assetId', 'Choose a valid certificate thumbnail upload.');
  const { imageUrl, width, height, mimeType, fileSize } = asset;
  if (typeof imageUrl !== 'string' || imageUrl.length > 512 ||
      !/^https:\/\/i\.ibb\.co\/[\w-]+\/[\w.-]+$/.test(imageUrl) || /\/(?:\.|\.\.)$/.test(imageUrl) ||
      !['image/png', 'image/jpeg', 'image/webp'].includes(mimeType) ||
      [width, height].some((value) => !Number.isSafeInteger(value) || value < 1 || value > 6000) ||
      width * height > 20_000_000 || !Number.isSafeInteger(fileSize) || fileSize < 1 || fileSize > 8 * 1024 * 1024) {
    invalid('image.assetId', 'The certificate upload contains invalid image metadata.');
  }
  return { assetId: input.assetId, imageUrl, width, height, mimeType, fileSize, altText: input.altText };
}

async function list(collection, request, owner) {
  const { category, status, words, page, limit } = readQuery(request.query, owner);
  const filter = {
    ...(!owner ? publicFilter : status && { status }),
    ...(category && { category }),
    ...(words.length && { $and: words.map((word) => {
      const literal = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return { $or: [{ searchText: { $regex: literal } }, { credentialId: { $regex: literal, $options: 'i' } }] };
    }) }),
  };
  const [docs, total, groups] = await Promise.all([
    collection.find(filter, { projection: owner ? ownerProjection : summaryProjection })
      .sort(owner ? ownerSort : publicSort).skip((page - 1) * limit).limit(limit).toArray(),
    collection.countDocuments(filter),
    owner ? collection.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]).toArray() : null,
  ]);
  const countsByStatus = { draft: 0, published: 0, archived: 0 };
  for (const { _id, count } of groups ?? []) if (Object.hasOwn(countsByStatus, _id)) countsByStatus[_id] = count;
  return { items: docs.map((doc) => present(doc, { owner })), page, limit, total, ...(owner && { countsByStatus }) };
}

function searchText({ title, issuer, description }) {
  return normalize([title, issuer, description].join(' '));
}

function version(record) {
  return `"${record.updatedAt.toISOString()}"`;
}

function ownerResponse(response, record, status = 200) {
  return response.set('ETag', version(record)).status(status).json({ item: present(record, { owner: true }) });
}

function checkVersion(request, record) {
  const match = request.get('If-Match');
  if (match !== undefined && match !== version(record)) throw changed();
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function createIdentity(ownerId, key, changes) {
  if (key === undefined) return { _id: new ObjectId() };
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(key)) {
    throw new BlogError(400, 'INVALID_REQUEST', 'Invalid idempotency key', { 'Idempotency-Key': 'Use 16 to 128 letters, numbers, underscores, or hyphens.' });
  }
  return {
    _id: new ObjectId(digest(['certifications', ownerId, key]).slice(0, 24)),
    createRequestHash: digest([ownerId, key, changes]),
  };
}

function replay(record, identity, response) {
  if (!identity.createRequestHash || record.createRequestHash !== identity.createRequestHash) throw duplicate();
  return ownerResponse(response, record);
}

export function certificationRoutes(collection, { owner = false, assets } = {}) {
  const router = Router();
  router.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    if (!collection) throw new BlogError(503, 'CERTIFICATIONS_UNAVAILABLE', 'Certificates are unavailable.');
    return next();
  });

  router.get('/', async (request, response) => response.json(await list(collection, request, owner)));

  router.get('/:id', async (request, response) => {
    const _id = recordId(request.params.id, owner);
    const record = await collection.findOne({ _id, ...(!owner && publicFilter) }, {
      projection: owner ? ownerProjection : detailProjection,
    });
    if (!record) throw missing();
    return owner ? ownerResponse(response, record) : response.json({ item: present(record, { detail: true }) });
  });

  if (!owner) return router;

  async function current(request) {
    const record = await collection.findOne({ _id: recordId(request.params.id, true) }, { projection: ownerProjection });
    if (!record) throw missing();
    checkVersion(request, record);
    return record;
  }

  async function update(response, previous, fields) {
    const updatedAt = new Date(Math.max(Date.now(), previous.updatedAt.getTime() + 1));
    const record = await collection.findOneAndUpdate(
      { _id: previous._id, updatedAt: previous.updatedAt },
      { $set: { ...fields, updatedAt } },
      { returnDocument: 'after', projection: ownerProjection },
    );
    if (!record) throw changed();
    return ownerResponse(response, record);
  }

  router.post('/', async (request, response) => {
    const { id: ownerId } = response.locals.owner;
    const changes = readCertificate(request.body);
    const identity = createIdentity(ownerId, request.get('Idempotency-Key'), changes);
    if (identity.createRequestHash) {
      const existing = await collection.findOne({ _id: identity._id });
      if (existing) return replay(existing, identity, response);
    }
    const last = changes.displayOrder === undefined
      ? await collection.findOne({}, { sort: { displayOrder: -1 }, projection: { displayOrder: 1 } })
      : null;
    const displayOrder = changes.displayOrder ?? Math.min(maxDisplayOrder, (last?.displayOrder ?? -1) + 1);
    const image = await resolveImage(changes.image ?? null, assets, ownerId);
    const now = new Date();
    const record = {
      ...identity, description: '', category: null, issueDate: null, expirationDate: null,
      credentialId: '', showCredentialId: false, verificationUrl: '', featured: false,
      ...changes, image, displayOrder, status: 'draft', createdAt: now, updatedAt: now,
    };
    record.searchText = searchText(record);
    try {
      await collection.insertOne(record);
    } catch (error) {
      if (!(error instanceof MongoServerError) || error.code !== 11000 || !identity.createRequestHash) throw error;
      const existing = await collection.findOne({ _id: identity._id });
      if (!existing) throw changed();
      return replay(existing, identity, response);
    }
    return ownerResponse(response, record, 201);
  });

  router.patch('/:id', async (request, response) => {
    const previous = await current(request);
    const changes = readCertificate(request.body, previous);
    if (previous.status === 'published') requirePublishable({ ...previous, ...changes });
    if (Object.hasOwn(changes, 'image')) {
      changes.image = await resolveImage(changes.image, assets, response.locals.owner.id);
    }
    return update(response, previous, { ...changes, searchText: searchText({ ...previous, ...changes }) });
  });

  router.patch('/:id/status', async (request, response) => {
    const status = readStatus(request.body);
    const previous = await current(request);
    if (status === 'published') requirePublishable(previous);
    return status === previous.status ? ownerResponse(response, previous) : update(response, previous, { status });
  });

  router.delete('/:id', async (request, response) => {
    const previous = await current(request);
    const result = await collection.deleteOne({ _id: previous._id, updatedAt: previous.updatedAt });
    if (!result.deletedCount) throw changed();
    return response.status(204).end();
  });

  return router;
}
