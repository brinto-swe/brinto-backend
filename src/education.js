import { Router } from 'express';
import { ObjectId } from 'mongodb';

const projection = { institution: 1, degree: 1, current: 1, duration: 1, description: 1, logo: 1 };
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
  const { institution, degree, current, duration, description } = record;
  return {
    id: record._id.toHexString(), institution, degree, current, duration, description,
    logo: owner || !logo ? logo : { imageUrl: logo.imageUrl, width: logo.width, height: logo.height },
  };
}

export function educationRoutes(collection, { owner = false, assets } = {}) {
  const router = Router();
  router.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    if (!collection) return response.status(503).json({ error: 'Education is unavailable.' });
    return next();
  });

  router.get('/', async (_request, response) => {
    const records = await collection.find(publicRecords, { projection }).sort({ displayOrder: 1, _id: 1 }).toArray();
    response.json({ items: records.map((record) => present(record, owner)) });
  });

  if (owner) router.patch('/:id/logo', async (request, response) => {
    const { id } = request.params;
    const body = request.body;
    if (!objectId(id) || !body || Object.keys(body).length !== 1 ||
        !Object.hasOwn(body, 'assetId') || (body.assetId !== null && !objectId(body.assetId))) {
      return response.status(400).json({ error: 'Supply a valid education ID and a logo asset ID or null.' });
    }

    let logo = null;
    if (body.assetId !== null) {
      if (!assets) return response.status(503).json({ error: 'University logo uploads are unavailable.' });
      const asset = await assets.findOne({
        _id: new ObjectId(body.assetId), ownerId: response.locals.owner.id, purpose: 'education-logo',
      });
      logo = logoMetadata(asset && { ...asset, assetId: body.assetId });
      if (!logo) return response.status(422).json({ error: 'Choose a valid university logo upload.' });
    }

    const record = await collection.findOneAndUpdate(
      { _id: new ObjectId(id), ...publicRecords },
      logo ? { $set: { logo } } : { $unset: { logo: '' } },
      { projection, returnDocument: 'after' },
    );
    if (!record) return response.status(404).json({ error: 'Education record not found.' });
    return response.json({ item: present(record, true) });
  });

  return router;
}
