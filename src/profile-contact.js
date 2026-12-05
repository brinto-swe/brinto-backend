import express, { Router } from 'express';
import { BlogError, readId } from './blog/validation.js';

const profileId = 'public-profile';
const socialKeys = ['github', 'linkedin', 'youtube', 'medium', 'x', 'website', 'discord'];
const imagePurposes = { image: 'profile', heroImages: 'hero-banner', whatsappQr: 'whatsapp-qr', wechatQr: 'wechat-qr' };
const qrAlt = { whatsappQr: 'WhatsApp contact QR code', wechatQr: 'WeChat contact QR code' };
const limits = { name: 100, nickname: 60, title: 150, bio: 1500, research: 1000, email: 254, phone: 40, whatsappPhone: 40, qqNumber: 20, location: 150,
  ...Object.fromEntries(socialKeys.map((key) => [key, 2048])) };
const emailPattern = /^[^\s@%?#&:/<>]+@[^\s@%?#&:/<>]+\.[^\s@%?#&:/<>]+$/u;
const phonePattern = /^\+?[\d ().-]+$/;
const invalid = (field) => new BlogError(422, 'VALIDATION_ERROR', 'Check the submitted fields.', { [field]: 'Invalid value.' });
const missing = () => new BlogError(404, 'NOT_FOUND', 'Message not found.');
const noStore = (_request, response, next) => {
  response.set('Cache-Control', 'no-store');
  next();
};

function object(value, keys, field = 'body') {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key))) {
    throw invalid(field);
  }
  return value;
}

function clean(value, key, max, required = false) {
  if (typeof value !== 'string' || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value)) throw invalid(key);
  const text = value.normalize('NFC').replace(/\r\n?/g, '\n').trim();
  if ((required && !text) || text.length > max) throw invalid(key);
  return text;
}

function email(value) {
  if (value && !emailPattern.test(value)) throw invalid('email');
  return value.toLowerCase();
}

function validPhone(value) {
  return phonePattern.test(value) && /^\d{5,15}$/.test(value.replace(/\D/g, ''));
}

const qqPattern = /^\d{5,20}$/;

function https(value, key) {
  if (!value) return '';
  try {
    const url = new URL(value);
    if (/^https:\/\//i.test(value) && url.protocol === 'https:' && !url.username && !url.password && !/\s|\\/u.test(value)) return url.href;
  } catch {
    // Report the field error below.
  }
  throw invalid(key);
}

function imageView(image) {
  if (!image) return null;
  const { imageUrl, width, height, mimeType, fileSize } = image;
  if (typeof imageUrl !== 'string' || !/^https:\/\/i\.ibb\.co\/[\w-]+\/[\w.-]+$/.test(imageUrl) ||
      ['.', '..'].includes(imageUrl.split('/').at(-1)) ||
      !['image/jpeg', 'image/png', 'image/webp'].includes(mimeType) ||
      ![width, height, fileSize].every((value) => Number.isSafeInteger(value) && value > 0)) return null;
  return { imageUrl, width, height, mimeType, fileSize };
}

function profileImageView(stored, owner) {
  const image = imageView(stored);
  return image && owner ? { ...image, assetId: stored.assetId } : image;
}

function qrView(stored, field, owner) {
  const image = imageView(stored);
  if (!image) return null;
  const altText = qrAlt[field];
  if (owner) return { ...image, assetId: stored.assetId, altText };
  const { imageUrl, width, height } = image;
  return { imageUrl, width, height, altText };
}

async function readProfileImage(value, field, assets, ownerId) {
  if (value === null) return null;
  const { assetId } = object(value, ['assetId'], field);
  if (typeof assetId !== 'string' || !/^[\da-f]{24}$/i.test(assetId)) throw invalid(field);
  const asset = await assets.findOne({ _id: readId(assetId), ownerId, purpose: imagePurposes[field] });
  const image = imageView(asset);
  if (!image || (field !== 'image' &&
      (image.width > 6000 || image.height > 6000 || image.width * image.height > 20_000_000 || image.fileSize > 8 * 1024 * 1024))) {
    throw invalid(field);
  }
  return { ...image, assetId };
}

function profileView(row, owner) {
  const fields = Object.fromEntries(Object.keys(limits).map((key) => {
    const text = typeof row?.[key] === 'string' ? row[key] : '';
    if (key === 'email' && !emailPattern.test(text)) return [key, ''];
    if (key === 'phone' && !phonePattern.test(text)) return [key, ''];
    if (key === 'whatsappPhone' && !validPhone(text)) return [key, ''];
    if (key === 'qqNumber' && !qqPattern.test(text)) return [key, ''];
    if (socialKeys.includes(key)) {
      try {
        return [key, https(text, key)];
      } catch {
        return [key, ''];
      }
    }
    return [key, text];
  }));
  return {
    ...fields,
    image: profileImageView(row?.image, owner),
    heroImages: (row?.heroImages ?? [row?.heroBannerOne, row?.heroBannerTwo])
      .map((stored) => profileImageView(stored, owner)).filter(Boolean),
    whatsappQr: qrView(row?.whatsappQr, 'whatsappQr', owner),
    wechatQr: qrView(row?.wechatQr, 'wechatQr', owner),
  };
}

export function profileRoutes(collections, owner = false) {
  const router = Router();
  router.use(noStore);
  router.get('/', async (_request, response) => {
    response.json({ profile: profileView(await collections.portfolioSettings.findOne({ _id: profileId }), owner) });
  });
  if (owner) router.patch('/', async (request, response) => {
    const body = object(request.body, [...Object.keys(limits), ...Object.keys(imagePurposes)]);
    const changes = {};
    for (const [key, value] of Object.entries(body)) {
      if (key === 'heroImages') {
        if (!Array.isArray(value) || value.length > 20) throw invalid(key);
        changes[key] = [];
        for (const item of value) {
          if (item === null) throw invalid(key);
          changes[key].push(await readProfileImage(item, key, collections.mediaAssets, response.locals.owner.id));
        }
        continue;
      }
      if (Object.hasOwn(imagePurposes, key)) {
        changes[key] = await readProfileImage(value, key, collections.mediaAssets, response.locals.owner.id);
        continue;
      }
      const text = clean(value, key, limits[key]);
      if (['phone', 'whatsappPhone'].includes(key) && text && !validPhone(text)) throw invalid(key);
      if (key === 'qqNumber' && text && !qqPattern.test(text)) throw invalid(key);
      if (!['bio', 'research'].includes(key) && /[\n\t]/.test(text)) throw invalid(key);
      changes[key] = key === 'email' ? email(text) : socialKeys.includes(key) ? https(text, key) : text;
    }
    if (!Object.keys(changes).length) throw invalid('body');
    const now = new Date();
    const row = await collections.portfolioSettings.findOneAndUpdate(
      { _id: profileId }, { $set: { ...changes, updatedAt: now }, $setOnInsert: { createdAt: now } },
      { upsert: true, returnDocument: 'after' },
    );
    response.json({ profile: profileView(row, owner) });
  });
  return router;
}

export function contactRoutes(collection, config) {
  const router = Router();
  // Shared budget works behind the Next.js proxy without trusting forwarded client headers.
  let resetAt = 0;
  let attempts = 0;
  const senders = new Map();
  router.use(noStore);
  router.post('/', (request, response, next) => {
    if (request.get('Origin') !== config.publicOrigin) throw new BlogError(403, 'UNTRUSTED_ORIGIN', 'Untrusted origin.');
    const now = Date.now();
    if (now >= resetAt) {
      resetAt = now + 10 * 60_000;
      attempts = 0;
      senders.clear();
    }
    const limited = () => {
      response.set('Retry-After', String(Math.ceil((resetAt - now) / 1000)));
      throw new BlogError(429, 'RATE_LIMITED', 'Too many submissions. Please try again later.');
    };
    if (attempts >= 60) limited();
    attempts += 1;
    if (!request.is('application/json')) throw new BlogError(415, 'UNSUPPORTED_REQUEST', 'Use JSON.');
    response.locals.contactLimit = limited;
    return next();
  }, express.json({ limit: '20kb', inflate: false }), async (request, response) => {
    const body = object(request.body, ['name', 'email', 'subject', 'message', 'website']);
    if (body.website !== undefined && body.website !== '') throw invalid('body');
    const submission = {
      name: clean(body.name, 'name', 100, true),
      email: email(clean(body.email, 'email', 254, true)),
      subject: clean(body.subject, 'subject', 150, true),
      message: clean(body.message, 'message', 3000, true),
    };
    for (const key of ['name', 'subject']) if (/[\n\t]/.test(submission[key])) throw invalid(key);
    const count = senders.get(submission.email) ?? 0;
    if (count >= 3) response.locals.contactLimit();
    senders.set(submission.email, count + 1);
    await collection.insertOne({ ...submission, read: false, archived: false, createdAt: new Date() });
    response.status(201).json({ received: true });
  });
  return router;
}

function messageView(row) {
  const { _id, name, email, subject, message, archived, read, createdAt } = row;
  return { id: String(_id), name, email, subject, message, archived, read, createdAt };
}

function messageId(value) {
  if (!/^[\da-f]{24}$/i.test(value)) throw invalid('id');
  return readId(value);
}

export function messageRoutes(collection) {
  const router = Router();
  const latest = { createdAt: -1, _id: -1 };
  router.get('/summary', async (_request, response) => {
    const [total, unread, rows] = await Promise.all([
      collection.countDocuments(),
      collection.countDocuments({ read: false, archived: false }),
      collection.find({ archived: false }, { projection: { message: 0 } }).sort(latest).limit(5).toArray(),
    ]);
    response.json({ total, unread, recent: rows.map(messageView) });
  });
  router.get('/', async (request, response) => {
    const { page = '1', q = '', status = '' } = request.query;
    if (typeof page !== 'string' || !/^[1-9]\d{0,4}$/.test(page)) throw invalid('page');
    if (!['', 'unread', 'read', 'archived'].includes(status)) throw invalid('status');
    const search = clean(q, 'q', 100);
    const filter = { archived: status === 'archived' };
    if (status === 'read' || status === 'unread') filter.read = status === 'read';
    if (search) {
      const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = ['name', 'email', 'subject', 'message'].map((key) => ({ [key]: regex }));
    }
    const limit = 12;
    const total = await collection.countDocuments(filter);
    const current = Math.min(Number(page), Math.max(1, Math.ceil(total / limit)));
    const items = await collection.find(filter, { projection: { message: 0 } }).sort(latest).skip((current - 1) * limit).limit(limit).toArray();
    response.json({ items: items.map(messageView), total, page: current, limit });
  });
  router.get('/:id', async (request, response) => {
    const row = await collection.findOne({ _id: messageId(request.params.id) });
    if (!row) throw missing();
    response.json({ message: messageView(row) });
  });
  router.patch('/:id', async (request, response) => {
    const body = object(request.body, ['read', 'archived']);
    if (!Object.keys(body).length || Object.values(body).some((value) => typeof value !== 'boolean')) throw invalid('body');
    const row = await collection.findOneAndUpdate(
      { _id: messageId(request.params.id) }, { $set: body }, { returnDocument: 'after' },
    );
    if (!row) throw missing();
    response.json({ message: messageView(row) });
  });
  router.delete('/:id', async (request, response) => {
    const result = await collection.deleteOne({ _id: messageId(request.params.id) });
    if (!result.deletedCount) throw missing();
    response.status(204).end();
  });
  return router;
}
