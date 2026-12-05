import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { MongoServerError, ObjectId } from 'mongodb';
import { createApp } from '../src/app.js';

const ownerEmail = 'owner@example.test';
const publicOrigin = 'http://localhost:3000';
const admin = '/admin/certifications';
const publicPath = '/certifications';
const base = { title: 'Certificate', issuer: 'Example Academy', category: 'cloud' };

function matches(doc, filter) {
  return Object.entries(filter).every(([key, value]) => {
    if (key === '$and') return value.every((part) => matches(doc, part));
    if (key === '$or') return value.some((part) => matches(doc, part));
    if (value instanceof ObjectId) return value.equals(doc[key]);
    if (value instanceof Date) return +value === +doc[key];
    if (value?.$regex !== undefined) return typeof doc[key] === 'string' && new RegExp(value.$regex, value.$options).test(doc[key]);
    return doc[key] === value;
  });
}

function project(doc, projection) {
  if (!doc || !projection) return doc;
  const result = { _id: doc._id };
  for (const key of Object.keys(projection)) {
    const [root, nested] = key.split('.');
    if (!nested && doc[root] !== undefined) result[root] = doc[root];
    if (nested && doc[root]?.[nested] !== undefined) (result[root] ??= {})[nested] = doc[root][nested];
  }
  return result;
}

function sort(rows, order) {
  return rows.sort((a, b) => {
    for (const [key, direction] of Object.entries(order)) {
      if (a[key] < b[key]) return -direction;
      if (a[key] > b[key]) return direction;
    }
    return 0;
  });
}

function memoryCertificates() {
  const docs = [];
  return {
    docs,
    async findOne(filter, options = {}) {
      const rows = docs.filter((doc) => matches(doc, filter));
      if (options.sort) sort(rows, options.sort);
      return project(rows[0], options.projection);
    },
    find(filter, options) {
      let rows = docs.filter((doc) => matches(doc, filter));
      return {
        sort(order) { sort(rows, order); return this; },
        skip(n) { rows = rows.slice(n); return this; },
        limit(n) { rows = rows.slice(0, n); return this; },
        async toArray() { return rows.map((doc) => project(doc, options.projection)); },
      };
    },
    async countDocuments(filter) { return docs.filter((doc) => matches(doc, filter)).length; },
    aggregate() {
      return { async toArray() {
        return Array.from(Map.groupBy(docs, (doc) => doc.status), ([_id, rows]) => ({ _id, count: rows.length }));
      } };
    },
    async insertOne(doc) {
      if (docs.some((item) => item._id.equals(doc._id))) throw new MongoServerError({ code: 11000 });
      docs.push(doc);
    },
    async findOneAndUpdate(filter, { $set }, { projection }) {
      const doc = docs.find((item) => matches(item, filter));
      return doc ? project(Object.assign(doc, $set), projection) : null;
    },
    async deleteOne(filter) {
      const index = docs.findIndex((item) => matches(item, filter));
      if (index < 0) return { deletedCount: 0 };
      docs.splice(index, 1);
      return { deletedCount: 1 };
    },
  };
}

async function fixture(t) {
  const certificates = memoryCertificates();
  const image = { ownerId: 'owner-id', purpose: 'certification-thumbnail', imageUrl: 'https://i.ibb.co/test/cover.png',
    width: 640, height: 480, mimeType: 'image/png', fileSize: 500, providerImageId: 'private-provider-id' };
  const assets = [
    image,
    { ...image, imageUrl: 'https://i.ibb.co/test/replacement.webp', mimeType: 'image/webp' },
    { ...image, ownerId: 'other-id' },
    { ...image, purpose: 'project' },
    { ...image, width: 0 },
    { ...image, imageUrl: 'https://i.ibb.co/test/..' },
  ].map((asset) => ({ ...asset, _id: new ObjectId() }));
  const auth = { api: { async getSession({ headers }) {
    const cookie = headers.get('cookie');
    return cookie && {
      user: { id: 'owner-id', email: cookie === 'owner=no' ? 'other@example.test' : ownerEmail,
        emailVerified: cookie !== 'owner=unverified' },
      session: { expiresAt: new Date(cookie === 'owner=expired' ? 0 : Date.now() + 60000) },
    };
  } } };
  const server = createApp({
    config: { publicOrigin, ownerEmail },
    auth,
    database: { collections: { certifications: certificates, mediaAssets: {
      async findOne(filter) { return assets.find((asset) => matches(asset, filter)); },
    } } },
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  async function request(path, { method = 'GET', body, user = 'owner=yes', origin = publicOrigin, headers } = {}) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method, headers: { Origin: origin, ...(user && { Cookie: user }),
        ...(body !== undefined && { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return { status: response.status, etag: response.headers.get('etag'), data: response.status === 204 ? null : await response.json() };
  }
  return {
    assets, docs: certificates.docs, request, certificates,
    create: (body, headers) => request(admin, { method: 'POST', body, headers }),
    patch: (id, body, headers) => request(`${admin}/${id}`, { method: 'PATCH', body, headers }),
    status: (id, status) => request(`${admin}/${id}/status`, { method: 'PATCH', body: { status } }),
    publicRead: (path = publicPath) => request(path, { user: null }),
  };
}

test('owner middleware protects every Admin endpoint and checks mutation origin', async (t) => {
  const { request, docs } = await fixture(t);
  const id = new ObjectId();
  for (const [path, method, body] of [
    [admin, 'GET'], [`${admin}/${id}`, 'GET'], [admin, 'POST', base],
    [`${admin}/${id}`, 'PATCH', base], [`${admin}/${id}/status`, 'PATCH', { status: 'published' }],
    [`${admin}/${id}`, 'DELETE'],
  ]) {
    for (const [user, status] of [[null, 401], ['owner=no', 403], ['owner=unverified', 403], ['owner=expired', 401]]) {
      assert.equal((await request(path, { method, body, user })).status, status);
    }
    if (method !== 'GET') assert.equal((await request(path, { method, body, origin: 'https://wrong.example' })).status, 403);
  }
  assert.equal((await request(admin)).status, 200);
  assert.equal(docs.length, 0);
});

test('draft CRUD preserves identity, enforces stale-edit protection and deduplicates keyed POST retries', async (t) => {
  const { request, create, patch, status, publicRead, docs, certificates } = await fixture(t);
  const headers = { 'Idempotency-Key': 'test-creation-key-00001' };
  const results = await Promise.all([create(base, headers), create(base, headers)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 201]);
  const created = results.find(({ status }) => status === 201);
  const { id, createdAt, updatedAt } = created.data.item;
  assert.equal(results[0].data.item.id, results[1].data.item.id);
  assert.equal(docs.length, 1);
  assert.equal(created.data.item.status, 'draft');
  assert.equal(created.data.item.featured, false);
  assert.equal(created.data.item.showCredentialId, false);
  assert.equal(created.data.item.displayOrder, 0);
  assert.equal(createdAt, updatedAt);
  assert.equal(created.etag, `"${updatedAt}"`);
  assert.equal((await create({ ...base, issuer: 'Different' }, headers)).status, 409);
  assert.equal((await create(base, { 'Idempotency-Key': 'short' })).status, 400);
  const second = await create(base);
  assert.equal(second.data.item.displayOrder, 1);
  assert.equal((await request(`${admin}/${id}`)).data.item.id, id);

  for (const change of [{ _id: second.data.item.id }, { updatedAt }, { status: 'published' }, { searchText: 'manual' }, { ownerId: 'other' }]) {
    assert.equal((await patch(id, change)).status, 422);
  }
  const edited = await patch(id, { title: 'Edited', displayOrder: -2 }, { 'If-Match': created.etag });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.item.id, id);
  assert.equal(edited.data.item.createdAt, createdAt);
  assert.ok(edited.data.item.updatedAt > updatedAt);
  assert.equal((await patch(id, { issuer: 'Stale' }, { 'If-Match': created.etag })).status, 409);
  assert.equal((await request(`${admin}/${id}`, { method: 'DELETE', headers: { 'If-Match': created.etag } })).status, 409);
  const update = certificates.findOneAndUpdate;
  certificates.findOneAndUpdate = async (...args) => {
    docs[0].updatedAt = new Date(+docs[0].updatedAt + 1);
    return update.apply(certificates, args);
  };
  assert.equal((await patch(id, { title: 'Concurrent stale write' })).status, 409);
  assert.equal(docs[0].title, 'Edited');
  for (const method of ['GET', 'PATCH', 'DELETE']) {
    const body = method === 'PATCH' ? { title: 'Test' } : undefined;
    assert.equal((await request(admin + '/bad', { method, body })).status, 400);
    assert.equal((await request(`${admin}/${new ObjectId()}`, { method, body })).status, 404);
  }
  assert.equal((await status(new ObjectId(), 'published')).status, 404);
  assert.equal((await request(`${admin}/${id}`, { method: 'DELETE' })).status, 204);
  assert.equal((await publicRead(`${publicPath}/${id}`)).status, 404);
  assert.equal((await request(`${admin}/${id}`)).status, 404);
});

test('publication gates public responses and makes credential IDs opt-in on detail only', async (t) => {
  const { create, patch, request, status, publicRead, docs } = await fixture(t);
  const { data: { item: { id } } } = await create({ title: base.title, issuer: base.issuer, credentialId: 'private-id',
    description: 'Full description', verificationUrl: 'https://example.test/verify' });
  assert.equal((await publicRead(`${publicPath}/bad`)).status, 404);
  assert.equal((await publicRead(`${publicPath}/${new ObjectId()}`)).status, 404);
  assert.equal((await publicRead(`${publicPath}/${id}`)).status, 404);
  assert.deepEqual((await publicRead()).data, { items: [], page: 1, limit: 12, total: 0 });
  assert.ok((await status(id, 'published')).data.fields.category);
  assert.ok((await status(id, 'private')).data.fields.status);
  assert.equal((await patch(id, { category: 'other' })).status, 200);
  const minimal = await create(base);
  assert.equal((await status(minimal.data.item.id, 'published')).status, 200);
  docs[0].issueDate = '2025-02-29';
  assert.ok((await status(id, 'published')).data.fields.issueDate);
  assert.equal((await patch(id, { issueDate: '2024-02-29' })).status, 200);
  const published = await status(id, 'published');
  assert.equal(published.status, 200);
  assert.equal((await status(id, 'published')).etag, published.etag);
  assert.equal((await patch(id, { category: null })).status, 422);
  const detail = (await publicRead(`${publicPath}/${id}`)).data.item;
  assert.equal(detail.description, 'Full description');
  assert.equal(detail.verificationUrl, 'https://example.test/verify');
  for (const key of ['_id', 'credentialId', 'showCredentialId', 'status', 'verified', 'createdAt', 'updatedAt',
    'searchText', 'ownerId', 'createRequestHash']) assert.ok(!(key in detail));
  assert.equal((await request(`${admin}/${id}`)).data.item.credentialId, 'private-id');
  assert.equal((await patch(id, { showCredentialId: true })).status, 200);
  assert.equal((await publicRead(`${publicPath}/${id}`)).data.item.credentialId, 'private-id');
  const summary = (await publicRead()).data.items[0];
  for (const key of ['credentialId', 'description', 'verificationUrl', 'searchText', 'showCredentialId']) assert.ok(!(key in summary));
  assert.equal((await status(id, 'archived')).status, 200);
  assert.equal((await publicRead(`${publicPath}/${id}`)).status, 404);
  assert.ok(!(await publicRead()).data.items.some((item) => item.id === id));
  assert.equal((await status(id, 'draft')).data.item.status, 'draft');
  assert.equal((await publicRead(`${publicPath}/${id}`)).status, 404);
});

test('search, category, status, pagination and display ordering are stable', async (t) => {
  const { create, status, request, publicRead } = await fixture(t);
  const items = [];
  for (const values of [
    { title: 'Café C++', displayOrder: 3, featured: false },
    { title: 'Cloud Basics', issuer: 'Northern Academy', credentialId: 'Private-AB+[12]', displayOrder: 3, featured: true },
    { title: 'Cloud Labs', displayOrder: 3, featured: true },
    { title: 'Data Cloud Academy', category: 'data', displayOrder: 0 },
    { title: 'Inactive Cloud', category: 'cloud', displayOrder: 0 },
  ]) items.push((await create({ ...base, ...values })).data.item);
  for (const { id } of items.slice(0, 4)) assert.equal((await status(id, 'published')).status, 200);
  assert.equal((await status(items[4].id, 'archived')).status, 200);
  assert.equal((await create({ ...base, title: 'Draft certificate' })).status, 201);

  const expected = [items[1].id, items[2].id].sort();
  const publicPage = (await publicRead(`${publicPath}?category=cloud&limit=2`)).data;
  assert.equal(publicPage.total, 3);
  assert.deepEqual(publicPage.items.map(({ id }) => id), expected);
  assert.deepEqual((await publicRead(`${publicPath}?category=cloud&limit=2&page=2`)).data.items.map(({ id }) => id), [items[0].id]);
  assert.equal((await publicRead(`${publicPath}?category=cloud&limit=2&page=3`)).data.items.length, 0);
  assert.equal((await publicRead()).data.items[0].id, items[3].id);

  const issuer = (await request(`${admin}?q=NORTHERN&category=cloud&status=published`)).data;
  assert.deepEqual(issuer.items.map(({ id }) => id), [items[1].id]);
  assert.equal(issuer.total, 1);
  const credential = await request(`${admin}?q=${encodeURIComponent('private-ab+[12]')}`);
  assert.deepEqual(credential.data.items.map(({ id }) => id), [items[1].id]);
  assert.deepEqual(issuer.countsByStatus, { draft: 1, published: 4, archived: 1 });
  assert.equal((await request(`${admin}?q=CAFE%CC%81+C%2B%2B`)).data.items[0].id, items[0].id);
  assert.equal((await request(`${admin}?q=.%2B`)).data.total, 0);
  assert.equal((await request(`${admin}?status=archived&limit=1&page=2`)).data.items.length, 0);
  for (const query of ['page=0','page=10001','limit=0','limit=51','page=1&page=2','category=unknown','status=public']) {
    assert.equal((await request(`${admin}?${query}`)).status, 400, query);
  }
  assert.equal((await publicRead(`${publicPath}?status=archived`)).status, 400);
});

test('validates required fields, dates, URLs, field types and lengths', async (t) => {
  const { create, patch } = await fixture(t);
  for (const [field, value] of [
    ['title', ' '], ['issuer', undefined], ['description', 'x'.repeat(8001)], ['credentialId', 123],
    ['category', 'invalid'], ['featured', 'true'], ['showCredentialId', 1],
    ['displayOrder', 1000001], ['displayOrder', 1.5], ['issueDate', '2025-02-29'], ['issueDate', '2024-04-31'],
    ['issueDate', '0000-01-01'], ['issueDate', '2024-1-03'], ['expirationDate', '2024-02-28'],
    ['verificationUrl', 'https://user:secret@example.test'], ['verificationUrl', 'https://@example.test'],
    ['verificationUrl', 'https:///example.test'], ['verificationUrl', '//example.test'],
    ['verificationUrl', 'javascript:alert(1)'],
  ]) {
    const result = await create({ ...base, issueDate: '2024-02-29', [field]: value });
    assert.equal(result.status, 422, `${field}: ${value}`);
    assert.ok(result.data.fields[field]);
  }
  const good = await create({ ...base, issueDate: '2024-02-29', expirationDate: '2024-02-29', verificationUrl: 'http://example.test' });
  assert.equal(good.status, 201);
  assert.ok((await patch(good.data.item.id, { issueDate: '2024-03-01' })).data.fields.expirationDate);
  assert.equal((await patch(good.data.item.id, { expirationDate: null })).data.item.expirationDate, null);
});

test('attaches canonical owner thumbnails and never exposes private asset metadata publicly', async (t) => {
  const { assets, docs, create, patch, status, publicRead, request } = await fixture(t);
  const savedAssets = structuredClone(assets.map((asset) => ({ ...asset, _id: asset._id.toHexString() })));
  const selected = (asset) => ({ assetId: asset._id.toHexString(), altText: 'Certificate preview' });
  const first = await create({ ...base, image: selected(assets[0]) });
  assert.equal(first.status, 201);
  const { id, image } = first.data.item;
  assert.equal(image.assetId, assets[0]._id.toHexString());
  assert.equal(image.fileSize, 500);
  assert.ok(!('providerImageId' in image) && !('ownerId' in image));
  for (const invalidAsset of [...assets.slice(2), { _id: new ObjectId() }]) {
    assert.ok((await patch(id, { image: selected(invalidAsset) })).data.fields['image.assetId']);
    assert.equal((await create({ ...base, image: selected(invalidAsset) })).status, 422);
  }
  assert.equal((await patch(id, { image: { assetId: assets[0]._id.toHexString(), imageUrl: 'https://example.test' } })).status, 422);
  assert.deepEqual((await patch(id, { title: 'Keep image' })).data.item.image, image);
  assert.equal((await patch(id, { image: selected(assets[1]) })).data.item.image.imageUrl, assets[1].imageUrl);
  assert.equal((await status(id, 'published')).status, 200);
  docs[0].image.deleteUrl = 'private-deletion-url';
  docs[0].image.providerImageId = 'private-provider-field';
  const expected = { imageUrl: assets[1].imageUrl, width: 640, height: 480, mimeType: 'image/webp', altText: 'Certificate preview' };
  assert.deepEqual((await publicRead()).data.items[0].image, expected);
  assert.deepEqual((await publicRead(`${publicPath}/${id}`)).data.item.image, expected);
  assert.equal((await patch(id, { image: null })).data.item.image, null);
  assert.equal((await publicRead(`${publicPath}/${id}`)).data.item.image, null);
  assert.equal((await request(`${admin}/${id}`, { method: 'DELETE' })).status, 204);
  assert.deepEqual(assets.map((asset) => ({ ...asset, _id: asset._id.toHexString() })), savedAssets);
});
