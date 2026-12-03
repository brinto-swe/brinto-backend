import { MongoServerError } from 'mongodb';
import { ConfigError, loadConfig } from '../src/config.js';
import { createDatabase } from '../src/database.js';
import { reportError } from '../src/errors.js';
import { isProjectSlugIndex } from '../src/projects/routes.js';

async function main(args) {
  if (args.length !== 1 || !['--dry-run', '--apply-index'].includes(args[0])) {
    console.error('Usage: node scripts/prepare-projects.js --dry-run | --apply-index');
    process.exitCode = 1;
    return;
  }
  let database;
  try {
    const config = loadConfig();
    database = createDatabase(config);
    await database.connect({ prepareIndexes: false });
    const { projects } = database.collections;
    let indexes;
    try {
      indexes = await projects.listIndexes().toArray();
    } catch (error) {
      if (!(error instanceof MongoServerError) || error.code !== 26) throw error;
      indexes = [];
    }
    const ready = indexes.some(isProjectSlugIndex);
    console.log(JSON.stringify({ database: config.dbName, collection: 'projects', documents: await projects.countDocuments(), uniqueSlugIndex: ready }));
    if (args[0] === '--apply-index' && !ready) {
      await projects.createIndex({ slug: 1 }, { unique: true, collation: { locale: 'simple' } });
      console.log('Unique project slug index is ready.');
    }
  } catch (error) {
    if (error instanceof ConfigError) console.error(error.message);
    else reportError('Project setup failed', error);
    process.exitCode = 1;
  } finally {
    await database?.close();
  }
}

await main(process.argv.slice(2));
