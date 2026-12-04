import { MongoClient } from 'mongodb';
import { inspectSlugIndex, slugIndex } from '../src/scientific-articles/indexes.js';

const [mode, database, ...extra] = process.argv.slice(2);
if (!['--check', '--prepare'].includes(mode) || !/^brinto_scientific_local_[a-z0-9_]{1,32}$/.test(database ?? '') || extra.length) {
  console.error('Usage: node scripts/prepare-scientific-articles.js --check|--prepare brinto_scientific_local_<name>');
  process.exitCode = 1;
} else {
  // Deliberately use only the local MongoDB port and an explicitly named scratch database.
  const client = new MongoClient('mongodb://127.0.0.1:27017/?directConnection=true', { serverSelectionTimeoutMS: 2500 });
  try {
    const collection = client.db(database).collection('scientific_articles');
    const result = await inspectSlugIndex(collection);
    console.log(JSON.stringify({ database, index: slugIndex, ...result }, null, 2));
    if (result.conflicts.length) {
      console.error('Resolve duplicate slugs before preparing the index.');
      process.exitCode = 1;
    } else if (mode === '--prepare' && !result.ready) {
      await collection.createIndex({ slug: 1 }, slugIndex);
      const verified = await inspectSlugIndex(collection);
      if (!verified.ready || verified.conflicts.length) throw new Error('Index verification failed');
      console.log('Local unique slug index verified.');
    }
  } catch (error) {
    console.error(`Local index check failed${Number.isInteger(error?.code) ? ` (MongoDB code ${error.code})` : ''}.`);
    process.exitCode = 1;
  } finally {
    await client.close();
  }
}
