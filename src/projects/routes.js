import { Router } from 'express';
import { MongoServerError, ObjectId } from 'mongodb';
import { BlogError, normalize, readId } from '../blog/validation.js';
import { invalid, projectStatus, readProject, readProjectQuery, requirePublishable, safeProjectUrl } from './validation.js';

const publicFields = ['slug', 'title', 'shortDescription', 'description', 'categories', 'technologies', 'image', 'links', 'displayOrder', 'featured'];
const projection = Object.fromEntries(publicFields.map((key) => [key, 1]));
const missing = () => new BlogError(404, 'PROJECT_NOT_FOUND', 'Project not found');
const changed = () => new BlogError(409, 'PROJECT_CHANGED', 'The project changed. Reload it and try again.');

export function isProjectSlugIndex(index) {
  return index.unique === true && index.key.slug === 1 && Object.keys(index.key).length === 1 &&
    !index.sparse && !index.partialFilterExpression && (!index.collation || index.collation.locale === 'simple');
}

function present(doc, admin) {
  const item = Object.fromEntries(publicFields.map((key) => [key, doc[key]]));
  if (admin) return { id: doc._id.toHexString(), ...item, status: doc.status, createdAt: doc.createdAt, updatedAt: doc.updatedAt };
  if (item.image) {
    const { src, width, height, alt, crop } = item.image;
    item.image = { src, width, height, alt, ...(crop && { crop: { x: crop.x, y: crop.y, width: crop.width, height: crop.height } }) };
  }
  item.links = (Array.isArray(item.links) ? item.links : []).filter((link) =>
    typeof link?.label === 'string' && link.label.trim() && safeProjectUrl(link.url))
    .map(({ label, url }) => ({ label, url }));
  return item;
}

async function verifyImage(image, assets, ownerId) {
  if (!image?.asset) return;
  const { assetId, mimeType, fileSize } = image.asset;
  const asset = await assets.findOne({ _id: new ObjectId(assetId), ownerId, purpose: 'project' });
  if (!asset || asset.imageUrl !== image.src || asset.width !== image.width || asset.height !== image.height ||
      asset.mimeType !== mimeType || asset.fileSize !== fileSize) {
    invalid('image', 'Choose a valid project upload.');
  }
}

function searchText(project) {
  return normalize([project.title, project.shortDescription, project.description, ...project.technologies].join(' '));
}

async function list(request, collection, admin) {
  const { category, status, words, page, limit } = readProjectQuery(request.query, admin);
  const filter = {
    ...(!admin ? { status: 'published' } : status && { status }),
    ...(category && { categories: category }),
    ...(words.length && { $and: words.map((word) => ({ searchText: { $regex: word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') } })) }),
  };
  const counts = admin ? collection.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]).toArray() : null;
  const [docs, total, groups, featuredTotal] = await Promise.all([
    collection.find(filter, admin ? {} : { projection })
      .sort(admin ? { updatedAt: -1, _id: -1 } : { displayOrder: 1, featured: -1, _id: 1 })
      .skip((page - 1) * limit).limit(limit).toArray(),
    collection.countDocuments(filter),
    counts,
    admin ? null : collection.countDocuments({ status: 'published', featured: true }),
  ]);
  const countsByStatus = { draft: 0, published: 0, archived: 0 };
  for (const { _id, count } of groups ?? []) if (Object.hasOwn(countsByStatus, _id)) countsByStatus[_id] = count;
  return { items: docs.map((doc) => present(doc, admin)), total, page, limit, ...(admin ? { countsByStatus } : { featuredTotal }) };
}

export function publicProjectRoutes(collection) {
  const router = Router();
  router.get('/', async (request, response) => {
    response.set('Cache-Control', 'no-store');
    response.json(await list(request, collection, false));
  });
  return router;
}

export function ownerProjectRoutes(collection, assets) {
  const router = Router();
  async function find(id) {
    const doc = await collection.findOne({ _id: readId(id) });
    if (!doc) throw missing();
    return doc;
  }
  async function update(previous, changes) {
    const updatedAt = new Date(Math.max(Date.now(), previous.updatedAt.getTime() + 1));
    const doc = await collection.findOneAndUpdate(
      { _id: previous._id, updatedAt: previous.updatedAt }, { $set: { ...changes, updatedAt } },
      { returnDocument: 'after' },
    );
    if (!doc) throw changed();
    return present(doc, true);
  }

  router.get('/', async (request, response) => response.json(await list(request, collection, true)));
  router.get('/:id', async (request, response) => response.json({ item: present(await find(request.params.id), true) }));
  router.post('/', async (request, response) => {
    const project = readProject(request.body);
    await verifyImage(project.image, assets, response.locals.owner.id);
    let indexes;
    try {
      indexes = await collection.listIndexes().toArray();
    } catch (error) {
      if (!(error instanceof MongoServerError) || error.code !== 26) throw error;
      indexes = [];
    }
    if (!indexes.some(isProjectSlugIndex)) {
      throw new BlogError(503, 'PROJECT_INDEX_REQUIRED', 'Project creation is unavailable until the slug index is prepared.');
    }
    const now = new Date();
    const doc = { _id: new ObjectId(), ...project, status: 'draft', createdAt: now, updatedAt: now, searchText: searchText(project) };
    try {
      await collection.insertOne(doc);
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000 && error.keyPattern?.slug) {
        throw new BlogError(409, 'SLUG_CONFLICT', 'This slug is already in use.', { slug: 'Choose a different slug.' });
      }
      throw error;
    }
    response.status(201).json({ item: present(doc, true) });
  });
  router.patch('/:id', async (request, response) => {
    const previous = await find(request.params.id);
    const project = readProject(request.body, previous);
    if (Object.hasOwn(request.body, 'image')) await verifyImage(project.image, assets, response.locals.owner.id);
    if (previous.status === 'published') requirePublishable(project);
    response.json({ item: await update(previous, { ...project, searchText: searchText(project) }) });
  });
  router.patch('/:id/status', async (request, response) => {
    const status = projectStatus(request.body);
    const previous = await find(request.params.id);
    if (status === 'published') requirePublishable(previous);
    response.json({ item: await update(previous, { status }) });
  });
  router.delete('/:id', async (request, response) => {
    const result = await collection.deleteOne({ _id: readId(request.params.id) });
    if (!result.deletedCount) throw missing();
    response.sendStatus(204);
  });
  return router;
}
