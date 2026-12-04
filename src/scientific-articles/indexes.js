import { MongoServerError } from 'mongodb';
import { isProjectSlugIndex } from '../projects/routes.js';

export const slugIndex = { name: 'scientific_articles_slug_unique', unique: true, collation: { locale: 'simple' } };

export async function hasSlugIndex(collection) {
  try {
    return (await collection.listIndexes().toArray()).some(isProjectSlugIndex);
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 26) return false;
    throw error;
  }
}

export async function inspectSlugIndex(collection) {
  const [ready, conflicts] = await Promise.all([
    hasSlugIndex(collection),
    collection.aggregate([
      { $group: { _id: '$slug', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: 25 },
    ], { collation: { locale: 'simple' } }).toArray(),
  ]);
  return { ready, conflicts };
}
