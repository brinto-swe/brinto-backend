import express, { Router } from 'express';
import { Binary } from 'mongodb';
import { BlogError } from './blog/validation.js';

const limit = 1024 * 1024;
const prefix = 'public-document:';
const kinds = ['resume', 'cv'];
const metadata = { name: 1, size: 1, mimeType: 1, updatedAt: 1, enabled: 1 };
const unavailable = () => new BlogError(404, 'DOCUMENT_NOT_FOUND', 'Document not available.');

function idFor(kind) {
  if (!kinds.includes(kind)) throw unavailable();
  return prefix + kind;
}

function present(doc) {
  if (!doc || typeof doc.name !== 'string' || !/\.pdf$/i.test(doc.name) ||
      !Number.isSafeInteger(doc.size) || doc.size < 12 || doc.size > limit ||
      doc.mimeType !== 'application/pdf') return null;
  const { name, size, mimeType, updatedAt } = doc;
  return { name, size, mimeType, updatedAt };
}

function filename(header) {
  let value;
  try { value = decodeURIComponent(header ?? '').normalize('NFC').trim(); } catch { return null; }
  if (!/^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._()-]*\.pdf$/iu.test(value) || value.length > 180) return null;
  return value;
}

function pdf(bytes) {
  return Buffer.isBuffer(bytes) && bytes.length <= limit &&
    /^%PDF-(?:1\.[0-7]|2\.0)(?:\r|\n)/.test(bytes.subarray(0, 16).toString('ascii')) &&
    /%%EOF[\x00\t\n\f\r ]*$/.test(bytes.subarray(-1024).toString('latin1'));
}

export function documentRoutes(collection, owner = false) {
  const router = Router();
  router.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    if (!collection) throw new BlogError(503, 'DOCUMENTS_UNAVAILABLE', 'Documents are unavailable.');
    return next();
  });

  router.get('/', async (_request, response) => {
    const documents = await Promise.all(kinds.map(async (kind) => {
      const doc = await collection.findOne({ _id: idFor(kind), ...(!owner && { enabled: true }) }, { projection: metadata });
      const item = present(doc);
      return [kind, item && (owner ? { ...item, enabled: doc.enabled === true } : item)];
    }));
    response.json({ documents: Object.fromEntries(documents) });
  });

  router.get('/:kind/:disposition', async (request, response) => {
    const { kind, disposition } = request.params;
    if (!['view', 'download'].includes(disposition)) throw unavailable();
    const doc = await collection.findOne({ _id: idFor(kind), ...(!owner && { enabled: true }) });
    const item = present(doc);
    const bytes = doc?.data instanceof Binary ? Buffer.from(doc.data.value()) : doc?.data;
    if (!item || !pdf(bytes) || bytes.length !== item.size) throw unavailable();
    const ascii = item.name.replace(/[^a-zA-Z0-9._ -]/g, '_');
    response.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${disposition === 'view' ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(item.name).replace(/[()]/g, (char) => '%' + char.charCodeAt(0).toString(16))}`,
      'X-Content-Type-Options': 'nosniff',
    }).send(bytes);
  });

  if (!owner) return router;

  router.put('/:kind', express.raw({ type: 'application/pdf', limit, inflate: false }), async (request, response) => {
    const _id = idFor(request.params.kind);
    const name = filename(request.get('X-Document-Filename'));
    if (!name || !pdf(request.body)) throw new BlogError(422, 'INVALID_PDF', 'Choose a PDF up to 1 MiB with a valid filename.');
    const item = await collection.findOneAndUpdate({ _id }, {
      $set: { name, size: request.body.length, mimeType: 'application/pdf', data: new Binary(request.body), updatedAt: new Date() },
      $setOnInsert: { enabled: false },
    }, { upsert: true, returnDocument: 'after', projection: metadata });
    response.json({ item: { ...present(item), enabled: item.enabled === true } });
  });

  router.patch('/:kind', async (request, response) => {
    const _id = idFor(request.params.kind);
    if (typeof request.body?.enabled !== 'boolean' || Object.keys(request.body).length !== 1) {
      throw new BlogError(422, 'INVALID_DOCUMENT_VISIBILITY', 'Provide a boolean enabled value.');
    }
    const doc = await collection.findOne({ _id });
    const item = present(doc);
    const bytes = doc?.data instanceof Binary ? Buffer.from(doc.data.value()) : doc?.data;
    if (!item || (request.body.enabled && (!pdf(bytes) || bytes.length !== item.size))) throw unavailable();
    const result = await collection.updateOne({ _id, updatedAt: doc.updatedAt }, { $set: { enabled: request.body.enabled } });
    if (!result.matchedCount) throw new BlogError(409, 'DOCUMENT_CHANGED', 'The document changed. Reload and try again.');
    response.json({ item: { ...item, enabled: request.body.enabled } });
  });

  router.delete('/:kind', async (request, response) => {
    if (!(await collection.deleteOne({ _id: idFor(request.params.kind) })).deletedCount) throw unavailable();
    response.status(204).end();
  });
  return router;
}
