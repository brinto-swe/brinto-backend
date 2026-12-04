import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { MongoServerError, ObjectId } from 'mongodb';
import { createApp } from '../src/app.js';
import { inspectSlugIndex, slugIndex } from '../src/scientific-articles/indexes.js';

const path = '/api/scientific-articles';
const admin = '/api/admin/scientific-articles';
const input = {
  title: 'Fixture Study', abstract: 'Abstract term', description: 'Complete description term',
  publicationName: 'Fixture Journal', authors: ['First Author', 'Second Author'],
  publicationDate: '2024-02-29', doi: 'https://doi.org/10.1234/fixture',
  researchArea: 'AI', keywords: ['Fixture keyword'], paperUrl: 'https://example.test/paper',
  pdfUrl: 'https://example.test/paper.pdf',
};
const field = (row, key) => key.split('.').reduce((value, part) => value?.[part], row);

function matches(row, filter) {
  return Object.entries(filter).every(([key, value]) => {
    if (key === '$and') return value.every((term) => matches(row, term));
    const actual = field(row, key);
    if (value instanceof ObjectId) return value.equals(actual);
    if (value?.$regex !== undefined) return new RegExp(value.$regex).test(actual);
    if (value?.$gt !== undefined) return actual > value.$gt;
    return actual === value;
  });
}
function order(rows, sort) {
  return [...rows].sort((left, right) => {
    for (const [key, direction] of Object.entries(sort)) {
      const a = field(left, key), b = field(right, key);
      if (a !== b) {
        if (a < b) return -direction;
        if (a > b) return direction;
      }
    }
    return 0;
  });
}
function project(row, projection) {
  if (!row) return null;
  return projection ? Object.fromEntries(Object.keys(projection).map((key) => [key, row[key]])) : { ...row };
}
function collection() {
  const docs = [];
  const storage = {
    docs,
    indexes: [{ key: { slug: 1 }, ...slugIndex }],
    listIndexes: () => ({ async toArray() { return storage.indexes; } }),
    async findOne(filter, options) { return project(docs.find((row) => matches(row, filter)), options?.projection); },
    find(filter, options) {
      let rows = docs.filter((row) => matches(row, filter));
      return {
        sort(keys) { rows = order(rows, keys); return this; },
        skip(n) { rows = rows.slice(n); return this; },
        limit(n) { rows = rows.slice(0, n); return this; },
        async toArray() { return rows.map((row) => project(row, options?.projection)); },
      };
    },
    async countDocuments(filter) { return docs.filter((row) => matches(row, filter)).length; },
    aggregate(pipeline) {
      let rows = [...docs];
      for (const step of pipeline) {
        if (step.$match) rows = rows.filter((row) => matches(row, step.$match));
        if (step.$sort) rows = order(rows, step.$sort);
        if (step.$limit) rows = rows.slice(0, step.$limit);
        if (step.$group) {
          const groups = Map.groupBy(rows, (row) => field(row, step.$group._id.slice(1)));
          rows = [...groups].map(([_id, items]) => ({ _id,
            ...(step.$group.label ? { label: items[0].researchArea.label } : { count: items.length }) }));
        }
      }
      return { async toArray() { return rows; } };
    },
    async insertOne(doc) {
      if (docs.some(({ slug }) => slug === doc.slug)) throw new MongoServerError({ code: 11000, keyPattern: { slug: 1 } });
      docs.push(doc);
    },
    async findOneAndUpdate(filter, update) {
      const doc = docs.find((row) => matches(row, filter));
      if (!doc) return null;
      Object.assign(doc, update.$set);
      doc.version += update.$inc.version;
      return { ...doc };
    },
    async deleteOne(filter) {
      const index = docs.findIndex((row) => matches(row, filter));
      if (index < 0) return { deletedCount: 0 };
      docs.splice(index, 1);
      return { deletedCount: 1 };
    },
  };
  return storage;
}

export function scientificFixture(publicOrigin, mediaFetch) {
  const articles = collection();
  const cover = { _id: new ObjectId(), ownerId: 'owner-fixture', purpose: 'scientific-article-cover',
    imageUrl: 'https://i.ibb.co/sample/test.png', width: 320, height: 240, mimeType: 'image/png', fileSize: 120, providerImageId: 'private' };
  const wrong = { ...cover, _id: new ObjectId(), purpose: 'project' };
  const assets = [cover, wrong];
  const mediaAssets = {
    async findOne(filter) { return assets.find((value) => matches(value, filter)); },
    async insertOne(asset) { assets.push(asset); },
  };
  const ownerEmail = 'owner@example.test';
  const auth = { api: { async getSession({ headers }) {
    const cookie = headers.get('cookie');
    if (!cookie) return null;
    return { user: { id: 'owner-fixture', email: cookie === 'fixture=owner' ? ownerEmail : 'other@example.test', emailVerified: true },
      session: { expiresAt: new Date(Date.now() + 60000) } };
  } } };
  const app = createApp({ config: { publicOrigin, ownerEmail, ...(mediaFetch && { imgBBKey: 'fixture-key' }) }, auth,
    database: { collections: { scientificArticles: articles, mediaAssets } }, mediaFetch });
  return { app, articles, cover, wrong };
}

async function setup(t) {
  const origin = 'https://portfolio.example.test';
  const state = scientificFixture(origin);
  const server = state.app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  async function call(url, { method = 'GET', body, actor = 'owner', version, requestOrigin = origin } = {}) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method, headers: { Origin: requestOrigin, ...(actor && { Cookie: `fixture=${actor}` }),
        ...(body !== undefined && { 'Content-Type': 'application/json' }), ...(version && { 'If-Match': version }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return { status: response.status, etag: response.headers.get('etag'), data: response.status === 204 ? null : await response.json() };
  }
  return { ...state, call,
    create: (fields = {}) => call(admin, { method: 'POST', body: { ...input, ...fields } }),
    status: (record, status) => call(`${admin}/${record.data.item.id}/status`, { method: 'PATCH', body: { status }, version: record.etag }),
  };
}

test('article lifecycle, explicit public projection and aggregate research area count', async (t) => {
  const { call, create, status, cover } = await setup(t);
  assert.equal((await call(path, { actor: null })).data.total, 0);
  const first = await create({ cover: { assetId: String(cover._id), altText: 'Graph' } });
  assert.equal(first.status, 201);
  assert.equal(first.data.item.status, 'draft');
  assert.equal(first.data.item.featured, false);
  assert.deepEqual(first.data.item.authors, input.authors);
  assert.equal(first.data.item.doi, '10.1234/fixture');
  assert.equal((await call(path + '/fixture-study')).status, 404);
  const second = await create({ slug: 'second', researchArea: 'ＡＩ' });
  const third = await create({ slug: 'third', researchArea: 'Artificial   Intelligence' });
  const archived = await create({ slug: 'archived', researchArea: 'Excluded area' });
  for (const record of [first, second, third]) assert.equal((await status(record, 'published')).status, 200);
  assert.equal((await status(archived, 'archived')).status, 200);
  assert.equal((await call(path + '/archived')).status, 404);
  const list = (await call(path + '?researchArea=AI&limit=1&page=1')).data;
  assert.equal(list.total, 2);
  assert.equal(list.items.length, 1);
  assert.equal(list.uniqueResearchAreaCount, 2);
  assert.deepEqual(list.items[0].cover, { imageUrl: cover.imageUrl, width: 320, height: 240, altText: 'Graph' });
  assert.ok(!('description' in list.items[0]));
  const page2 = (await call(path + '?researchArea=ai&limit=1&page=2')).data;
  assert.equal(page2.items[0].slug, 'second');
  assert.equal(page2.uniqueResearchAreaCount, 2);
  const article = (await call(path + '/fixture-study')).data.item;
  assert.equal(article.description, input.description);
  assert.equal(article.pdfUrl, input.pdfUrl);
  for (const key of ['status', 'id', '_id', 'version', 'searchText', 'updatedAt']) assert.ok(!(key in article));
  assert.ok(!('assetId' in article.cover));
  assert.ok(!JSON.stringify(article).includes('providerImageId'));
  const owner = (await call(admin + '?q=Second+Author+description&status=published&researchArea=ai&limit=1')).data;
  assert.equal(owner.total, 2);
  assert.deepEqual(owner.countsByStatus, { draft: 0, published: 3, archived: 1 });
});

test('validation, trusted owner, cover purpose, index readiness, concurrent slug and version conflicts', async (t) => {
  const { call, create, articles, wrong } = await setup(t);
  for (const fields of [
    { publicationDate: '2023-02-29' }, { publicationDate: '2024-04-31' }, { paperUrl: 'http://example.test/' },
    { pdfUrl: 'https://user@example.test/' }, { doi: 'https://doi.org/invalid' }, { authors: [] },
    { status: 'published' }, { featured: true }, { version: 2 }, { cover: { assetId: String(wrong._id) } },
  ]) assert.equal((await create(fields)).status, 422, JSON.stringify(fields));
  assert.equal((await call(admin, { actor: null })).status, 401);
  assert.equal((await call(admin, { actor: 'other', method: 'POST', body: input })).status, 403);
  assert.equal((await call(admin, { method: 'POST', body: input, requestOrigin: 'https://wrong.test' })).status, 403);
  const indexes = articles.indexes;
  articles.indexes = [];
  assert.equal((await create()).status, 503);
  assert.deepEqual(await inspectSlugIndex(articles), { ready: false, conflicts: [] });
  articles.indexes = indexes;
  const results = await Promise.all([create(), create()]);
  assert.deepEqual(results.map((entry) => entry.status).sort(), [201, 409]);
  const first = results.find((record) => record.status === 201);
  articles.docs.push({ ...articles.docs[0] });
  assert.deepEqual((await inspectSlugIndex(articles)).conflicts, [{ _id: 'fixture-study', count: 2 }]);
  articles.docs.pop();
  const url = admin + '/' + first.data.item.id;
  assert.equal((await call(url, { method: 'PATCH', body: { featured: true } })).status, 428);
  assert.equal((await call(url, { method: 'PATCH', version: first.etag, body: { slug: 'different' } })).status, 422);
  const second = await call(url, { method: 'PATCH', version: first.etag, body: { featured: true, cover: null } });
  assert.equal(second.data.item.featured, true);
  assert.equal((await call(url, { method: 'DELETE', version: first.etag })).status, 409);
  assert.equal((await call(url, { method: 'DELETE', version: second.etag })).status, 204);
  assert.equal((await call(url)).status, 404);
});
