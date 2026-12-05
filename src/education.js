import { Router } from 'express';
import { ObjectId } from 'mongodb';
import { BlogError } from './blog/validation.js';

const projection = { institution: 1, degree: 1, current: 1, department: 1, start: 1, end: 1, duration: 1, description: 1, research: 1, logo: 1 };
const publicRecords = { status: 'published', visibility: 'public' };
const objectId = (value) => typeof value === 'string' && /^[a-f\d]{24}$/.test(value);
const imgBBUrl = /^https:\/\/i\.ibb\.co\/[\w-]+\/[\w.-]+$/;

function logoMetadata(logo) {
  if (!logo || !objectId(logo.assetId) || typeof logo.imageUrl !== 'string' ||
      !imgBBUrl.test(logo.imageUrl) || /\/(?:\.|\.\.)$/.test(logo.imageUrl) ||
      !['image/png', 'image/webp', 'image/jpeg'].includes(logo.mimeType) ||
      !Number.isSafeInteger(logo.width) || logo.width < 1 || logo.width > 6000 ||
      !Number.isSafeInteger(logo.height) || logo.height < 1 || logo.height > 6000 ||
      logo.width * logo.height > 20_000_000 ||
      !Number.isSafeInteger(logo.fileSize) || logo.fileSize < 1 || logo.fileSize > 8 * 1024 * 1024) return null;
  const { assetId, imageUrl, width, height, mimeType, fileSize } = logo;
  return { assetId, imageUrl, width, height, mimeType, fileSize };
}

function present(record, owner) {
  const logo = logoMetadata(record.logo);
  const { institution, degree, current, department, start, end, duration, description, research } = record;
  return {
    id: record._id.toHexString(), institution, degree, current, department, start, end, duration, description, research,
    ...(owner && { status: record.status, visibility: record.visibility }),
    logo: owner || !logo ? logo : { imageUrl: logo.imageUrl, width: logo.width, height: logo.height },
  };
}

const limits = { institution: 200, degree: 200, department: 200, start: 7, end: 7, description: 2000, research: 2000 };
const formFields = [...Object.keys(limits), 'current', 'assetId'];
const month = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;
const invalid = (message) => new BlogError(400, 'INVALID_EDUCATION', message);
const missing = () => new BlogError(404, 'EDUCATION_NOT_FOUND', 'Education record not found.');

function readChanges(body, previous) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      !Object.keys(body).length || Object.keys(body).some((key) => !formFields.includes(key))) {
    throw invalid('Supply only supported education fields.');
  }

  const fields = {};
  for (const [key, limit] of Object.entries(limits)) {
    if (!Object.hasOwn(body, key)) continue;
    const value = body[key];
    if (typeof value !== 'string' || value.length > limit) {
      throw invalid(`${key} must be text of up to ${limit} characters.`);
    }
    fields[key] = value.trim();
  }
  if (Object.hasOwn(body, 'current')) {
    if (typeof body.current !== 'boolean') throw invalid('Currently studying must be a boolean.');
    fields.current = body.current;
  }

  const next = { ...previous, ...fields };
  if (!next.institution || !next.degree) throw invalid('Institution and degree are required.');
  for (const field of ['start', 'end']) {
    if (fields[field] && !month.test(fields[field])) throw invalid('Use dates in YYYY-MM format.');
  }
  if (next.current) {
    if (fields.end) throw invalid('Clear the end date while currently studying.');
    if (fields.current === true && next.end) fields.end = '';
  } else if (next.start && next.end && next.end < next.start) {
    throw invalid('End date must be on or after start date.');
  }
  return fields;
}

async function readLogo(assetId, assets, ownerId) {
  if (assetId === null) return null;
  if (!objectId(assetId)) throw invalid('Choose a valid university logo asset.');
  if (!assets) throw new BlogError(503, 'UPLOAD_UNAVAILABLE', 'University logo uploads are unavailable.');
  const asset = await assets.findOne({
    _id: new ObjectId(assetId), ownerId, purpose: 'education-logo',
  });
  const logo = logoMetadata(asset && { ...asset, assetId });
  if (!logo) throw new BlogError(422, 'INVALID_EDUCATION_LOGO', 'Choose a valid university logo upload.');
  return logo;
}

function recordId(id) {
  if (!objectId(id)) throw invalid('Supply a valid education ID.');
  return new ObjectId(id);
}

export function educationRoutes(collection, { owner = false, assets } = {}) {
  const router = Router();
  router.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    if (!collection) return response.status(503).json({ error: 'Education is unavailable.' });
    return next();
  });

  router.get('/', async (_request, response) => {
    const records = await collection.find(owner ? {} : publicRecords, {
      projection: owner ? { ...projection, status: 1, visibility: 1 } : projection,
    }).sort({ displayOrder: 1, _id: 1 }).toArray();
    response.json({ items: records.map((record) => present(record, owner)) });
  });

  if (!owner) return router;

  router.post('/', async (request, response) => {
    const fields = readChanges(request.body, { current: false });
    const logo = await readLogo(request.body.assetId ?? null, assets, response.locals.owner.id);
    const last = await collection.findOne({}, { sort: { displayOrder: -1 }, projection: { displayOrder: 1 } });
    const displayOrder = Number.isSafeInteger(last?.displayOrder) ? last.displayOrder + 1 : 0;
    const now = new Date();
    const record = {
      _id: new ObjectId(), current: false, ...fields, ...(logo && { logo }),
      ...publicRecords, displayOrder, createdAt: now, updatedAt: now,
    };
    await collection.insertOne(record);
    return response.status(201).json({ item: present(record, true) });
  });

  router.patch('/:id', async (request, response) => {
    const _id = recordId(request.params.id);
    const previous = await collection.findOne({ _id });
    if (!previous) throw missing();
    const fields = readChanges(request.body, previous);
    const logo = Object.hasOwn(request.body, 'assetId')
      ? await readLogo(request.body.assetId, assets, response.locals.owner.id)
      : undefined;
    const updatedAt = new Date(Math.max(Date.now(), (previous.updatedAt?.getTime() ?? 0) + 1));
    const record = await collection.findOneAndUpdate(
      { _id, updatedAt: previous.updatedAt ?? { $exists: false } },
      { $set: { ...fields, ...(logo && { logo }), updatedAt }, ...(logo === null && { $unset: { logo: '' } }) },
      { returnDocument: 'after' },
    );
    if (!record) throw new BlogError(409, 'EDUCATION_CHANGED', 'The education record changed. Reload it and try again.');
    return response.json({ item: present(record, true) });
  });

  router.delete('/:id', async (request, response) => {
    const result = await collection.deleteOne({ _id: recordId(request.params.id) });
    if (!result.deletedCount) throw missing();
    return response.status(204).end();
  });

  return router;
}
