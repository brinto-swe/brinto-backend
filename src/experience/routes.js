import { Router } from 'express';
import { ObjectId } from 'mongodb';
import { BlogError, readId } from '../blog/validation.js';
import { experienceSearch, readExperience, readList, readStatus, requirePublishable, statuses } from './validation.js';

const fields = ['company', 'position', 'employmentType', 'location', 'startDate', 'endDate', 'current', 'description', 'technologies', 'displayOrder'];
const projection = Object.fromEntries(fields.map((key) => [key, 1]));
const order = { displayOrder: 1, startDate: -1, _id: 1 };
const changed = () => new BlogError(409, 'EXPERIENCE_CHANGED', 'This experience changed. Reload it and try again.');
const token = (record) => `"${record.version}"`;

function present(record, owner) {
  return {
    id: record._id.toHexString(),
    ...Object.fromEntries(fields.map((key) => [key, record[key]])),
    ...(owner && { status: record.status, version: record.version, createdAt: record.createdAt, updatedAt: record.updatedAt }),
  };
}

function send(response, record, code = 200) {
  return response.set('ETag', token(record)).status(code).json({ item: present(record, true) });
}

export function experienceRoutes(collection, owner = false) {
  const router = Router();
  router.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    if (!collection) throw new BlogError(503, 'EXPERIENCE_UNAVAILABLE', 'Experience is unavailable.');
    next();
  });
  router.get('/', async (request, response) => {
    if (!owner) {
      const rows = await collection.find({ status: 'published' }, { projection }).sort(order).toArray();
      return response.json({ items: rows.map((record) => present(record, false)), total: rows.length, page: 1, limit: rows.length });
    }
    const { search, status, type, page, limit } = readList(request.query);
    const filter = {
      ...(status && { status }),
      ...(type && { employmentType: type }),
      ...(search && { $and: [...new Set(search.split(/\s+/u))].map((word) => ({
        searchText: { $regex: word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') },
      })) }),
    };
    const [rows, total, groups, employmentTypes] = await Promise.all([
      collection.find(filter).sort(order).skip((page - 1) * limit).limit(limit).toArray(),
      collection.countDocuments(filter),
      collection.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]).toArray(),
      collection.distinct('employmentType'),
    ]);
    const countsByStatus = Object.fromEntries(statuses.map((key) => [key, 0]));
    for (const { _id, count } of groups) if (Object.hasOwn(countsByStatus, _id)) countsByStatus[_id] = count;
    response.json({ items: rows.map((record) => present(record, true)), total, page, limit, countsByStatus, employmentTypes: employmentTypes.sort() });
  });
  if (!owner) return router;

  async function find(request) {
    const record = await collection.findOne({ _id: readId(request.params.id) });
    if (!record) throw new BlogError(404, 'EXPERIENCE_NOT_FOUND', 'Experience not found.');
    if (request.method !== 'GET') {
      const match = request.get('If-Match');
      if (match === undefined) throw new BlogError(428, 'VERSION_REQUIRED', 'Reload this experience before editing.');
      if (match !== token(record)) throw changed();
    }
    return record;
  }

  async function update(response, previous, changes) {
    const record = await collection.findOneAndUpdate(
      { _id: previous._id, version: previous.version },
      { $set: { ...changes, updatedAt: new Date() }, $inc: { version: 1 } },
      { returnDocument: 'after' },
    );
    if (!record) throw changed();
    return send(response, record);
  }

  router.get('/:id', async (request, response) => send(response, await find(request)));
  router.post('/', async (request, response) => {
    const fields = readExperience(request.body);
    const now = new Date();
    const record = { _id: new ObjectId(), ...fields, status: 'draft', version: 1, searchText: experienceSearch(fields), createdAt: now, updatedAt: now };
    await collection.insertOne(record);
    return send(response, record, 201);
  });
  router.patch('/:id', async (request, response) => {
    const previous = await find(request);
    const fields = readExperience(request.body, previous);
    if (previous.status === 'published') requirePublishable(fields);
    return update(response, previous, { ...fields, searchText: experienceSearch(fields) });
  });
  router.patch('/:id/status', async (request, response) => {
    const previous = await find(request);
    return update(response, previous, { status: readStatus(request.body, previous) });
  });
  router.delete('/:id', async (request, response) => {
    const previous = await find(request);
    const result = await collection.deleteOne({ _id: previous._id, version: previous.version });
    if (!result.deletedCount) throw changed();
    return response.status(204).end();
  });
  return router;
}
