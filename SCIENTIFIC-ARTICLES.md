# Scientific Articles CMS

The MongoDB collection is `scientific_articles`. Documents use BSON
ObjectIds and BSON creation/update dates. Content dates are calendar date
strings (`YYYY-MM-DD`). Authors retain submission order. Records store the
title, immutable slug, abstract, description, publication name and date, DOI,
research area label and normalized key, keywords, paper and optional PDF URLs,
optional cover metadata, featured flag, display order, state, normalized
search text, and integer concurrency version. The server creates unfeatured
drafts. Archived records must return to draft before publishing.

| Method and path | Contract |
| --- | --- |
| `GET /api/scientific-articles` | Published summaries with `items, total, page, limit, researchAreas, uniqueResearchAreaCount`. Supports `researchArea`, `page`, `limit`. |
| `GET /api/scientific-articles/:slug` | Published full `{ item }`; draft, archived, and missing records return 404. |
| `GET /api/admin/scientific-articles` | Owner list. Supports `q`, `status`, `researchArea`, `page`, `limit`. Returns collection-wide `countsByStatus` and research area options. |
| `POST /api/admin/scientific-articles` | Creates an unfeatured draft with 201 and `{ item }`. Slug defaults from the title. |
| `GET /api/admin/scientific-articles/:id` | Owner detail and ETag. |
| `PATCH /api/admin/scientific-articles/:id` | Updates allowlisted details, excluding slug and status. |
| `PATCH /api/admin/scientific-articles/:id/status` | Changes publication state. |
| `DELETE /api/admin/scientific-articles/:id` | Deletes the record and returns 204. Its remote image is retained. |

List limits default to six public and twelve owner, at most 50. Ordering is
display order ascending, featured first on ties, publication date descending,
and ObjectId ascending. The matching list total reflects the selected filter.
`uniqueResearchAreaCount` counts normalized area keys across every published
record independently of pagination and filtering. Case, compatibility form
and whitespace normalize together. Labels such as AI and Artificial
Intelligence remain distinct. Public list responses omit full descriptions.
Public covers expose only URL, dimensions and alt text.

Owner changes to existing articles require the quoted version as `If-Match`.
Missing versions return 428 and stale versions return 409. Owner APIs use
the existing Better Auth session and origin checks. All responses are no-store.
Send `cover: { assetId, altText }` to select an owner-owned
`scientific-article-cover` upload, `cover: null` to clear it, or omit the
field to keep it.

## Index preparation

Creation requires a full unique ascending `{ slug: 1 }` index with simple
collation. The API refuses creation when this index is absent and maps
duplicate-key races to 409. Startup and API requests never create it.

For a disposable local MongoDB on `127.0.0.1:27017`, run:

```text
node scripts/prepare-scientific-articles.js --check brinto_scientific_local_demo
node scripts/prepare-scientific-articles.js --prepare brinto_scientific_local_demo
```

The check reports index readiness and up to 25 duplicate groups. Preparation
stops if duplicates exist and verifies the index afterward. The script only
accepts local scratch database names and uses no environment credentials.
Production requires a separately approved preflight and index operation.
