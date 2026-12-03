import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { MongoServerError, ObjectId } from 'mongodb';
import { createApp } from '../src/app.js';

function memoryProjects() {
  const docs = [];
  const matches = (doc, query) => Object.entries(query).every(([key, value]) => {
    if (key === '$and') return value.every((entry) => matches(doc, entry));
    if (value instanceof ObjectId) return value.equals(doc[key]);
    if (value instanceof Date) return value.getTime() === doc[key].getTime();
    if (Array.isArray(doc[key])) return doc[key].includes(value);
    if (value?.$regex !== undefined) return new RegExp(value.$regex).test(doc[key]);
    return doc[key] === value;
  });
  return {
    docs, indexed: false,
    listIndexes() { return { toArray: async () => this.indexed ? [{ key: { slug: 1 }, unique: true }] : [] }; },
    async insertOne(doc) {
      if (docs.some(({ slug }) => slug === doc.slug)) throw new MongoServerError({ code: 11000, keyPattern: { slug: 1 } });
      docs.push(doc);
    },
    async findOne(query) { return docs.find((doc) => matches(doc, query)); },
    async findOneAndUpdate(query, { $set }) {
      const doc = docs.find((item) => matches(item, query));
      if (!doc) return null;
      return Object.assign(doc, $set);
    },
    async deleteOne(query) {
      const index = docs.findIndex((item) => matches(item, query));
      if (index < 0) return { deletedCount: 0 };
      docs.splice(index, 1);
      return { deletedCount: 1 };
    },
    async countDocuments(query) { return docs.filter((doc) => matches(doc, query)).length; },
    aggregate() {
      const groups = Map.groupBy(docs, (doc) => doc.status);
      return { toArray: async () => Array.from(groups, ([_id, entries]) => ({ _id, count: entries.length })) };
    },
    find(query) {
      let rows = docs.filter((doc) => matches(doc, query));
      return {
        sort(order) {
          rows.sort((a, b) => {
            for (const [key, direction] of Object.entries(order)) {
              if (a[key] < b[key]) return -direction;
              if (a[key] > b[key]) return direction;
            }
            return 0;
          });
          return this;
        },
        skip(n) { rows = rows.slice(n); return this; },
        limit(n) { rows = rows.slice(0, n); return this; },
        async toArray() { return rows; },
      };
    },
  };
}

test('Projects CMS uses owner authorization, validates payloads, and exposes only published projects', async (t) => {
  const projects = memoryProjects();
  const media = { _id: new ObjectId(), ownerId: 'owner', purpose: 'project', imageUrl: 'https://i.ibb.co/test/cover.png',
    width: 137, height: 91, mimeType: 'image/png', fileSize: 456 };
  const image = { src: media.imageUrl, width: media.width, height: media.height, alt: 'Project cover',
    asset: { assetId: media._id.toHexString(), mimeType: media.mimeType, fileSize: media.fileSize } };
  const publicOrigin = 'http://localhost:3000';
  const ownerEmail = 'owner@example.test';
  const app = createApp({
    config: { publicOrigin, ownerEmail, secret: 'isolated-project-tests' },
    auth: { api: { async getSession({ headers }) {
      const id = headers.get('cookie');
      return id ? { user: { id: 'owner', email: id === 'owner=yes' ? ownerEmail : 'guest@example.test', emailVerified: true },
        session: { expiresAt: new Date('2099-01-01') } } : null;
    } } },
    database: { collections: { projects, mediaAssets: {
      async findOne({ _id, ownerId, purpose }) {
        return media._id.equals(_id) && ownerId === media.ownerId && purpose === media.purpose ? media : null;
      },
    } } },
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}/api`;
  async function request(path, { body, method = 'GET', user = 'owner=yes', site = publicOrigin } = {}) {
    const response = await fetch(origin + path, { method, headers: { Origin: site, ...(user && { Cookie: user }),
      ...(body && { 'Content-Type': 'application/json' }) }, body: body && JSON.stringify(body) });
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    return { status: response.status, data: response.status === 204 ? null : await response.json() };
  }
  const admin = '/admin/projects';
  const links = [{ label: 'Docs', url: 'https://example.test/docs' }, { label: 'Demo', url: 'http://example.test/' }];
  const project = { title: 'Café Project', shortDescription: 'A C++ project', description: 'Portfolio detail', image,
    categories: ['ai', 'academic'], technologies: ['C++'], links, displayOrder: 7, featured: true };
  const create = (body) => request(admin, { method: 'POST', body });
  const mutate = (id, status) => request(`${admin}/${id}/status`, { method: 'PATCH', body: { status } });
  assert.equal((await request(admin, { user: null })).status, 401);
  assert.equal((await request(admin, { user: 'owner=no' })).status, 403);
  assert.equal((await request(admin, { site: 'https://other.test', body: project, method: 'POST' })).status, 403);
  assert.equal((await create(project)).status, 503);
  assert.equal(projects.docs.length, 0);
  projects.indexed = true;
  assert.equal((await create({ ...project, status: 'published' })).status, 422);
  assert.equal((await create({ ...project, image: { ...image, width: 138 } })).status, 422);
  for (const url of ['javascript:alert(1)', '//example.test', 'https://user@example.test/', 'https:///example.test', 'https://exa mple.test']) {
    assert.equal((await create({ ...project, links: [{ label: 'Link', url }] })).status, 422);
  }
  const created = await create(project);
  assert.equal(created.status, 201);
  const { id, slug, status } = created.data.item;
  assert.equal(slug, 'cafe-project');
  assert.equal(status, 'draft');
  assert.equal((await create(project)).data.code, 'SLUG_CONFLICT');
  assert.equal((await request(admin + '/bad')).status, 400);
  assert.equal((await request(admin + '/' + new ObjectId())).status, 404);
  assert.deepEqual((await request(admin + '/' + id)).data.item.image, image);
  assert.equal((await request(admin + '/' + id, { method: 'PATCH', body: { slug: 'different' } })).status, 422);
  const reordered = [...links].reverse();
  assert.deepEqual((await request(admin + '/' + id, { method: 'PATCH', body: { links: reordered } })).data.item.links, reordered);
  const draft = await create({ slug: 'another-draft' });
  assert.equal((await mutate(draft.data.item.id, 'published')).status, 422);
  assert.equal((await request('/projects', { user: null })).data.total, 0);
  assert.equal((await mutate(id, 'published')).status, 200);
  // An older or manually entered bad link is filtered from public output as well.
  projects.docs[0].links.push({ label: '', url: 'https://example.test/' }, { label: 'Bad', url: 'javascript:alert(1)' });
  const publicPage = (await request('/projects?category=academic', { user: null })).data;
  assert.equal(publicPage.total, 1);
  assert.equal(publicPage.featuredTotal, 1);
  assert.deepEqual(publicPage.items[0].links, reordered);
  for (const key of ['_id', 'status', 'searchText', 'createdAt', 'updatedAt']) assert.ok(!(key in publicPage.items[0]));
  assert.ok(!publicPage.items[0].image.asset);
  const filtered = (await request(admin + '?q=C%2B%2B&category=ai&status=published&limit=1')).data;
  assert.equal(filtered.total, 1);
  assert.deepEqual(filtered.countsByStatus, { draft: 1, published: 1, archived: 0 });
  assert.deepEqual((await request(admin + '?page=2&limit=1')).data.items.map((item) => item.slug), ['another-draft']);
  assert.equal((await mutate(id, 'archived')).status, 200);
  assert.equal((await request('/projects', { user: null })).data.total, 0);
  assert.equal((await mutate(id, 'draft')).status, 200);
  assert.equal((await request(admin + '/' + id, { method: 'DELETE' })).status, 204);
  assert.equal((await request(admin + '/' + id)).status, 404);
});
