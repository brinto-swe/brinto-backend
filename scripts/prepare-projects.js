import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { MongoServerError, ObjectId } from 'mongodb';
import { normalize } from '../src/blog/validation.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { createDatabase } from '../src/database.js';
import { reportError } from '../src/errors.js';
import { isProjectSlugIndex } from '../src/projects/routes.js';
import { readProject, requirePublishable } from '../src/projects/validation.js';

const productionDatabase = 'brinto-portfolio';
const approved = [
  ['878240d71ee3062bafb5ae30', 'booknook', ['full-stack']],
  ['e73f4de1d0c6d57611970fdf', 'smart-medical-image-diagnosis-system-with-explainable-ai', ['ai', 'academic']],
  ['edaee7e7e267eaef3032ebc9', 'famenoor-store', ['web']],
];

// Fingerprint of the three source entries checked in the approved dry run.
const reviewedSource = 'ac21520ec48c3b2d86046259a758e05d8a7199bda9767ae8fc3f524909b9e0e6';

class MigrationError extends Error {}

export function buildCandidates(source) {
  const reviewed = source.map(({ name, category, additionalCategory, description, stack, thumbnail }) =>
    ({ name, category, additionalCategory, description, stack, thumbnail }));
  const fingerprint = createHash('sha256').update(JSON.stringify(reviewed)).digest('hex');
  if (fingerprint !== reviewedSource) throw new MigrationError('Project source differs from the approved dry run.');

  return approved.map(([id, slug, categories], displayOrder) => {
    const { name, description, stack, thumbnail } = reviewed[displayOrder];
    const project = readProject({
      title: name, slug, categories, technologies: stack, displayOrder, featured: true,
      shortDescription: description, description, image: { ...thumbnail, alt: '' }, links: [],
    });
    requirePublishable(project);
    const searchText = normalize([project.title, project.shortDescription, project.description, ...project.technologies].join(' '));
    return { _id: new ObjectId(id), ...project, status: 'published', searchText };
  });
}

async function listIndexes(collection) {
  try {
    return await collection.listIndexes().toArray();
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 26) return [];
    throw error;
  }
}

export function classifyProjects(candidates, rows) {
  const missing = [];
  const matched = new Set();
  for (const candidate of candidates) {
    const hits = rows.filter((row) => candidate._id.equals(row._id) || candidate.slug === row.slug);
    if (!hits.length) {
      missing.push(candidate);
      continue;
    }
    const [{ _id, createdAt, updatedAt, ...content }] = hits;
    const { _id: expectedId, ...expected } = candidate;
    if (hits.length !== 1 || !(_id instanceof ObjectId) || !expectedId.equals(_id) ||
        !isDeepStrictEqual(content, expected) || !Number.isFinite(createdAt?.getTime?.()) ||
        !Number.isFinite(updatedAt?.getTime?.()) || updatedAt < createdAt) {
      throw new MigrationError(`Conflicting ObjectId, slug, or content for ${candidate.slug}.`);
    }
    matched.add(hits[0]);
  }
  if (matched.size !== rows.length) throw new MigrationError('Unexpected documents are present in projects.');
  return missing;
}

function checkIndexes(indexes) {
  const unique = indexes.filter(isProjectSlugIndex);
  if (unique.length > 1 || indexes.some((index) =>
    !isProjectSlugIndex(index) && !(index.name === '_id_' && isDeepStrictEqual(index.key, { _id: 1 })))) {
    throw new MigrationError('Unexpected index configuration on projects.');
  }
  return unique.length === 1;
}

async function preflight(collection, candidates, session) {
  const rows = await collection.find({}, { session }).limit(candidates.length + 1).toArray();
  const missing = classifyProjects(candidates, rows);
  return { documents: rows.length, missing };
}

async function createSlugIndex(collection) {
  await collection.createIndex({ slug: 1 }, { unique: true, collation: { locale: 'simple' } });
}

async function main(args) {
  const [mode] = args;
  if (args.length !== 1 || !['--dry-run', '--apply-index', '--apply'].includes(mode)) {
    console.error('Usage: node scripts/prepare-projects.js --dry-run | --apply-index | --apply');
    process.exitCode = 1;
    return;
  }
  let database;
  let stage = 'Project setup';
  try {
    const config = loadConfig();
    if (mode === '--apply' && config.dbName !== productionDatabase) {
      throw new MigrationError(`--apply requires the configured database to be ${productionDatabase}.`);
    }
    database = createDatabase(config);
    await database.connect({ prepareIndexes: false });
    const { projects } = database.collections;
    const indexes = await listIndexes(projects);
    const ready = indexes.some(isProjectSlugIndex);
    if (mode === '--apply-index') {
      console.log(JSON.stringify({ database: config.dbName, collection: 'projects', documents: await projects.countDocuments(), uniqueSlugIndex: ready }));
      if (!ready) {
        await createSlugIndex(projects);
        console.log('Unique project slug index is ready.');
      }
      return;
    }

    const { projects: source } = await import('../../portfolio-frontend/data/portfolio.ts');
    const candidates = buildCandidates(source);
    const indexPresent = checkIndexes(indexes);
    const { documents, missing } = await preflight(projects, candidates);
    console.log(JSON.stringify({
      database: config.dbName, collection: 'projects', collectionExists: indexes.length > 0,
      documents, uniqueSlugIndex: indexPresent,
      candidates: candidates.map((candidate) => ({
        ...candidate, _id: { $oid: candidate._id.toHexString() },
        classification: missing.includes(candidate) ? 'missing' : 'existing',
      })),
    }, null, 2));
    if (mode === '--dry-run') return;

    stage = 'Prepare the approved project slug index';
    if (!indexPresent) await createSlugIndex(projects);
    if (!checkIndexes(await listIndexes(projects))) throw new MigrationError('Unique project slug index is missing.');
    console.log(JSON.stringify({ slugIndex: indexPresent ? 'already present' : 'created' }));

    stage = 'Insert approved projects in a transaction';
    const result = await database.client.withSession((session) =>
      session.withTransaction(async () => {
        const { missing } = await preflight(projects, candidates, session);
        if (missing.length) {
          const now = new Date();
          await projects.insertMany(missing.map((candidate) => ({
            ...candidate, createdAt: now, updatedAt: now,
          })), { session });
        }
        return { inserted: missing.length, skipped: candidates.length - missing.length };
      }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } }));
    console.log(JSON.stringify(result));

    stage = 'Verify production projects';
    const verification = await preflight(projects, candidates);
    if (verification.missing.length || !checkIndexes(await listIndexes(projects))) {
      throw new MigrationError('Post-migration verification failed.');
    }
    console.log(JSON.stringify({ verified: candidates.map(({ slug }) => slug), finalCount: verification.documents }));
  } catch (error) {
    if (error instanceof ConfigError || error instanceof MigrationError) console.error(error.message);
    else reportError(stage + ' failed', error);
    process.exitCode = 1;
  } finally {
    await database?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
