# Experience API

Public timeline records come from MongoDB collection `experience`. The
public endpoint uses a published-only projection and returns the full timeline
in display order, newest start month first on a tie, then ObjectId order.
No production collection or index is prepared by this feature.

| Method and path | Behavior |
| --- | --- |
| `GET /api/experience` | Public `{ items, total, page, limit }`. The complete timeline is page 1, with limit equal to the number returned. |
| `GET /api/admin/experience` | Owner list. Supports `q`, `status`, `employmentType`, `page`, and `limit` (default 12, max 50). Adds collection-wide `countsByStatus` and `employmentTypes`. |
| `POST /api/admin/experience` | Creates a draft and returns 201 with `{ item }`. |
| `GET /api/admin/experience/:id` | Full owner record and current ETag. |
| `PATCH /api/admin/experience/:id` | Updates allowlisted fields. |
| `PATCH /api/admin/experience/:id/status` | Sets `{ status }`. An archived record must return to draft before publishing. |
| `DELETE /api/admin/experience/:id` | Deletes one record and returns 204. |

Use `YYYY-MM` for dates. A current role has a null end date. A completed
role may omit its end date in a draft, and must have one to publish.
On all mutations of an existing record, send the quoted version from
`ETag` or the owner list's `version` as `If-Match`. Missing versions
return 428 and stale versions return 409. Responses use `Cache-Control: no-store`.
System timestamps and search text are server-managed. Public output omits
versions, status, search text, and timestamps. Owner routes use the existing
Better Auth session and trusted-origin checks.
