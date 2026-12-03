import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ObjectId } from 'mongodb';
import { education } from '../../portfolio-frontend/data/portfolio.ts';
import { loadConfig } from '../src/config.js';
import { createDatabase } from '../src/database.js';

// --dry-run performs reads only. --apply inserts only missing approved records.
const mode = process.argv[2];
if (process.argv.length !== 3 || !['--dry-run', '--apply'].includes(mode)) {
  console.error('Usage: node scripts/prepare-education.js --dry-run | --apply');
  process.exit(1);
}

const institution = 'Yangzhou University';
const approved = [
  {
    id: 'a7070822b5f144fee6839a57',
    degree: 'Master of Engineering',
    current: true,
    description: 'Research in artificial intelligence, neuro-symbolic AI, and agricultural computer vision.',
  },
  {
    id: 'b416b441401faeb6fbc06eaa',
    degree: 'Bachelor of Engineering in Software Engineering',
    current: false,
  },
];
const candidates = education.map(({ institution, degree, current, description, duration }, displayOrder) => {
  const key = JSON.stringify([institution, degree]);
  const _id = new ObjectId(createHash('sha256').update(key).digest('hex').slice(0, 24));
  return { _id, institution, degree, current, ...(description !== undefined && { description }),
    ...(duration !== undefined && { duration }), status: 'published', visibility: 'public', displayOrder };
});

function matchesCandidate(row, candidate) {
  return row._id instanceof ObjectId && row._id.equals(candidate._id) &&
    ['institution', 'degree', 'current', 'description', 'duration', 'status', 'visibility', 'displayOrder']
      .every((field) => row[field] === candidate[field]);
}

async function preflight(database, session) {
  const { education: collection } = database.collections;
  const options = { session };
  const count = await collection.countDocuments({}, options);
  const report = [];
  for (const candidate of candidates) {
    // Records are identified by BSON ObjectId and degree/institution, with no slug field.
    const rows = await collection.find({
      $or: [{ _id: candidate._id }, { institution: candidate.institution, degree: candidate.degree }],
    }, { ...options, collation: { locale: 'en', strength: 2 } }).toArray();
    const classification = !rows.length ? 'missing' :
      rows.length === 1 && matchesCandidate(rows[0], candidate) ? 'existing' : 'conflict';
    report.push({ classification, candidate });
  }
  return { count, report };
}

let database;
let stage = 'Validate approved source';
try {
  const expected = approved.map(({ id, ...record }, displayOrder) => ({
    _id: new ObjectId(id), institution, ...record, status: 'published', visibility: 'public', displayOrder,
  }));
  if (!isDeepStrictEqual(candidates, expected)) throw new Error('Source differs from the approved migration.');

  stage = 'Confirm production database';
  const config = loadConfig();
  if (config.dbName !== 'brinto-portfolio') throw new Error('Unexpected database.');
  database = createDatabase(config);
  await database.connect({ prepareIndexes: false });
  const { education: collection } = database.collections;
  const exists = Boolean(await database.db.listCollections({ name: 'education' }, { nameOnly: true }).next());
  const inspect = async (session) => {
    const { count, report } = await preflight(database, session);
    console.log(JSON.stringify({ database: config.dbName, collection: 'education', exists, count,
      report: report.map(({ classification, candidate: { _id, ...fields } }) => ({
        classification, candidate: { _id: { $oid: _id.toHexString() }, ...fields },
      })),
    }, null, 2));
    return report;
  };

  stage = 'Read-only conflict check';
  if (mode === '--dry-run') {
    await inspect();
  } else {
    await database.client.withSession(async (session) => {
      const result = await session.withTransaction(async () => {
        stage = 'Read-only conflict check';
        const report = await inspect(session);
        if (report.some(({ classification }) => classification === 'conflict')) {
          throw new Error('Conflicting Education candidate. Migration stopped.');
        }
        const missing = report.filter(({ classification }) => classification === 'missing');
        if (missing.length) {
          stage = 'Insert approved Education records';
          await collection.insertMany(missing.map(({ candidate }) => candidate), { session });
        }
        stage = 'Commit Education migration';
        return { inserted: missing.length, skipped: report.length - missing.length };
      }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
      console.log(JSON.stringify(result));
    });
    stage = 'Verify stored Education records';
    const { count, report } = await preflight(database);
    if (report.some(({ classification }) => classification !== 'existing')) throw new Error('Verification failed.');
    console.log(JSON.stringify({ verified: report.map(({ candidate }) => candidate._id.toHexString()), finalCount: count }));
  }
} catch (error) {
  console.error(`${stage} failed (${error.name}).${Number.isInteger(error.code) ? ` MongoDB code ${error.code}.` : ''}`);
  process.exitCode = 1;
} finally {
  await database?.close();
}
