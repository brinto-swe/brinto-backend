import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { MongoServerError, ObjectId } from 'mongodb';
import { createApp } from '../src/app.js';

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

export function memoryExperience() {
  const docs = [];
  return {
    docs,
    async findOne(filter, options = {}) {
      const rows = docs.filter((doc) => matches(doc, filter));
      if (options.sort) sort(rows, options.sort);
      return project(rows[0], options.projection);
    },
    find(filter, options = {}) {
      let rows = docs.filter((doc) => matches(doc, filter));
      return {
        sort(order) { sort(rows, order); return this; },
        skip(n) { rows = rows.slice(n); return this; },
        limit(n) { rows = rows.slice(0, n); return this; },
        async toArray() { return rows.map((doc) => project(doc, options.projection)); },
      };
    },
    async countDocuments(filter) { return docs.filter((doc) => matches(doc, filter)).length; },
    async distinct(key) { return [...new Set(docs.map((doc) => doc[key]))]; },
    aggregate() {
      return { async toArray() {
        return Array.from(Map.groupBy(docs, (doc) => doc.status), ([_id, rows]) => ({ _id, count: rows.length }));
      } };
    },
    async insertOne(doc) {
      if (docs.some((item) => item._id.equals(doc._id))) throw new MongoServerError({ code: 11000 });
      docs.push(doc);
    },
    async findOneAndUpdate(filter, { $set, $inc }, { projection }) {
      const doc = docs.find((item) => matches(item, filter));
      if (!doc) return null;
      Object.assign(doc, $set);
      for (const [key, value] of Object.entries($inc ?? {})) doc[key] += value;
      return project(doc, projection);
    },
    async deleteOne(filter) {
      const index = docs.findIndex((item) => matches(item, filter));
      if (index < 0) return { deletedCount: 0 };
      docs.splice(index, 1);
      return { deletedCount: 1 };
    },
  };
}


export function experienceFixture(publicOrigin) {
  const experience = memoryExperience();
  const ownerEmail = 'owner@example.test';
  const auth = { api: { async getSession({ headers }) {
    const cookie = headers.get('cookie');
    if (!cookie) return null;
    return { user: { id: 'owner-fixture', email: cookie === 'fixture=owner' ? ownerEmail : 'other@example.test', emailVerified: true },
      session: { expiresAt: new Date(Date.now() + 60000) } };
  } } };
  const app = createApp({ config: { publicOrigin, ownerEmail }, auth, database: { collections: { experience } } });
  return { app, experience };
}

const base = '/api/admin/experience';
const role = { company: 'Example Lab', position: 'Research Engineer', employmentType: 'Full-time',
  location: 'Example City', startDate: '2024-03', endDate: null, current: true,
  description: 'Building AI tools.', technologies: ['Python', 'React'], displayOrder: 0 };

async function setup(t) {
  const origin = 'https://portfolio.example.test';
  const { app, experience } = experienceFixture(origin);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  return { experience, async call(path, { method = 'GET', body, actor = 'owner', version, requestOrigin = origin } = {}) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { Origin: requestOrigin, ...(actor && { Cookie: `fixture=${actor}` }),
        ...(body !== undefined && { 'Content-Type': 'application/json' }), ...(version && { 'If-Match': version }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return { status: response.status, etag: response.headers.get('etag'), data: response.status === 204 ? undefined : await response.json() };
  } };
}

test('draft lifecycle, public projection, owner and origin protection, stale writes and deletion', async (t) => {
  const { call, experience } = await setup(t);
  const publicRead = () => call('/api/experience', { actor: null });
  assert.deepEqual((await publicRead()).data, { items: [], total: 0, page: 1, limit: 0 });
  assert.equal((await call(base, { actor: null })).status, 401);
  assert.equal((await call(base, { actor: 'other', method: 'POST', body: role })).status, 403);
  assert.equal((await call(base, { method: 'POST', body: role, requestOrigin: 'https://wrong.test' })).status, 403);
  const created = await call(base, { method: 'POST', body: role });
  assert.equal(created.status, 201);
  assert.equal(created.data.item.status, 'draft');
  assert.equal(created.etag, '"1"');
  assert.ok(experience.docs[0]._id instanceof ObjectId);
  assert.ok(experience.docs[0].createdAt instanceof Date);
  assert.equal((await publicRead()).data.total, 0);
  const path = base + '/' + created.data.item.id;
  assert.equal((await call(path)).etag, created.etag);
  assert.equal((await call(base + '/malformed')).status, 400);
  assert.equal((await call(path, { method: 'PATCH', body: { location: 'New City' } })).status, 428);
  const edits = await Promise.all(['New City', 'Other City'].map((location) =>
    call(path, { method: 'PATCH', body: { location }, version: created.etag })));
  assert.deepEqual(edits.map((edit) => edit.status).sort(), [200, 409]);
  const edit = edits.find((value) => value.status === 200);
  const published = await call(path + '/status', { method: 'PATCH', body: { status: 'published' }, version: edit.etag });
  assert.equal(published.status, 200);
  const publicItem = (await publicRead()).data.items[0];
  assert.equal(publicItem.id, created.data.item.id);
  for (const field of ['version', 'status', 'searchText', '_id', 'updatedAt', 'createdAt']) assert.equal(Object.hasOwn(publicItem, field), false);
  const archived = await call(path + '/status', { method: 'PATCH', body: { status: 'archived' }, version: published.etag });
  assert.equal((await publicRead()).data.total, 0);
  assert.equal((await call(path + '/status', { method: 'PATCH', body: { status: 'published' }, version: archived.etag })).status, 422);
  assert.equal((await call(path, { method: 'DELETE', version: published.etag })).status, 409);
  assert.equal((await call(path, { method: 'DELETE', version: archived.etag })).status, 204);
  assert.equal((await call(path)).status, 404);
});

test('validates dates and restricted fields; paginates filtered searches with collection-wide counts', async (t) => {
  const { call } = await setup(t);
  const create = (body) => call(base, { method: 'POST', body: { ...role, ...body } });
  for (const body of [
    { company: ' ' }, { startDate: '2024-13' }, { startDate: '0000-01' },
    { endDate: '2024-00', current: false }, { endDate: '2024-02', current: false },
    { endDate: '2025-03', current: true }, { searchText: 'fake' }, { version: 1 }, { status: 'published' },
    { displayOrder: 1.5 }, { technologies: Array(25).fill('Skill') },
  ]) assert.equal((await create(body)).status, 422, JSON.stringify(body));
  const first = await create({ current: false });
  assert.equal(first.status, 201);
  const noEnd = await call(base + '/' + first.data.item.id + '/status', {
    method: 'PATCH', body: { status: 'published' }, version: first.etag,
  });
  assert.equal(noEnd.status, 422);
  assert.ok(noEnd.data.fields.endDate);
  await create({ position: 'Research Developer', startDate: '2025-04' });
  await create({ position: 'Research Intern', employmentType: 'Internship' });
  const list = await call(base + '?q=research%20example&status=draft&employmentType=Full-time&page=2&limit=1');
  assert.equal(list.status, 200);
  assert.equal(list.data.total, 2);
  assert.equal(list.data.items[0].id, first.data.item.id);
  assert.deepEqual(list.data.countsByStatus, { draft: 3, published: 0, archived: 0 });
  assert.deepEqual(list.data.employmentTypes, ['Full-time', 'Internship']);
  assert.equal((await call(base + '?limit=51')).status, 422);
  assert.equal((await call(base + '?q=%5B%2B')).data.total, 0);
});
