# Brinto.dev API

Run the API with Node.js 24. From this folder, use `npm run dev` for local development or `npm start` with `NODE_ENV=production` on a standalone server.

For Vercel, use this backend folder as the project root and select the Express framework preset and Node.js 24. Vercel loads the default Express export in `src/app.js`. Leave `HOST` and `PORT` unset there. The function reuses a MongoDB client per warm instance and skips the standalone startup routine that creates application indexes. Better Auth manages its own indexes. Prepare required CMS indexes separately before accepting writes.

Set `BETTER_AUTH_URL` to the public Netlify origin (for example, `https://brinto-swe.netlify.app`) as a plain URL. Keep the MongoDB URI, Better Auth secret, reactions secret, and ImgBB key in the Vercel backend environment. On Netlify, set `BACKEND_ORIGIN` to the Vercel production origin for build and runtime and keep client requests on the Netlify site's same-origin `/api` paths.

After redeploying the backend, check `/api/health`, `/api/ready`, and `/api/auth/ok` directly on Vercel and through Netlify. If health works but readiness returns 503, check the Atlas connection settings and whether the database network access list allows the backend's egress. For runtime failures, use the active Vercel deployment's Runtime Logs while requesting the affected endpoint.

Use `.env.example` as the configuration reference. Set `OWNER_EMAIL` to the email address you control, `MONGODB_URI` to the complete connection string, and `DB_NAME` to the database to use. If you need a new backend secret, generate one in a private terminal with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` and store it only in the backend environment. Use `MONGODB_TRANSACTIONS=true` on a replica set or sharded deployment. A standalone MongoDB can run the API with this flag set to `false`, but the offline owner provisioning command requires transactions.

`BETTER_AUTH_URL` is the public Next.js origin, for example `http://localhost:3000` during local development and `https://brinto.dev` in production. Match the exact scheme, hostname, and port used in the browser. In the frontend, `BACKEND_ORIGIN` defaults to `http://127.0.0.1:5000`. If you deploy the services separately, set it to the internal Express origin before running `npm run build`. Set backend `HOST` to an address that Next.js can reach over your private network. Keep the backend listener private and expose the Next.js origin to browsers.

The API connects to MongoDB and creates its application indexes before listening. `GET /api/health` checks HTTP liveness, and `GET /api/ready` pings the database. `GET /api/auth/ok` checks the Better Auth handler. `GET /api/admin/session` requires an active session for the verified owner email. New application collections without indexes will be created by MongoDB when first written.

Better Auth uses shared per-path rate limits because the Next.js rewrite does not establish a trusted client IP header. Apply per-client limits at the public gateway if your deployment needs them.

## Bundled Blog seed

From the backend folder, run `node scripts/seed-blog.js --dry-run` with both project folders present. The script reads the original frontend articles and their public bilingual byline. It validates the content and publication eligibility with the Blog API validators, then reads the configured MongoDB `posts` collection. The per-article report shows missing slugs, equivalent records, and conflicts. Dry run skips index preparation and performs no write.

The bundled articles are publicly listed and already dated. The seed maps each original `YYYY-MM-DD` to midnight UTC in `publishedAt` and requires the same eligibility and past-date checks as the API before marking it published. Reading times and ordered categories come from the source. Search text uses the backend's derived fields. Slugs stay unchanged and the seed ObjectId is deterministic. Insertion timestamps are assigned only when an actual insert occurs.

The future `--apply` mode requires explicit approval before use. It inserts only rows classified as missing, requires the existing full unique slug index, and rechecks duplicate-key races. Equivalent and conflicting records are skipped. The script never replaces or deletes posts and never creates collections or indexes manually.

## Blog reactions

Set `REACTION_COOKIE_SECRET` in the Express environment to enable reactions. Generate a separate random value with the secret-generation command above and keep the same value across Express instances. Leaving it unset returns `503` from the reaction endpoints while the rest of the site remains available.

The reader initializes an anonymous visitor cookie with `GET /api/posts/:postId/reactions`. Subsequent `PUT` and `DELETE` requests require that cookie and the configured public origin. Responses include per-type counts, their `total`, and the current selection. The backend retains a derived identifier per visitor and uses the existing unique post-and-visitor index. Changing the secret invalidates existing reaction cookies. Saved reactions still contribute to article totals.

## Admin image uploads

Set `IMGBB_API_KEY` in the Express runtime environment and restart Express. `MEDIA_IMAGE_MAX_BYTES` defaults to 5 MiB (5242880 bytes) and accepts up to 8 MiB (8388608 bytes). In production, allow the configured image limit plus 16 KiB of multipart overhead through the hosting ingress and any reverse proxy. Align the uploader’s `maxBytes` prop if you change the default. [ImgBB API documentation](https://api.imgbb.com/)

The same-origin `POST /api/admin/media/images` accepts one multipart `image` file and one `purpose` field. Supported purposes are `profile`, `project`, `certification-thumbnail`, `blog-cover`, and `blog-content`. Uploads accept still JPEG, PNG, or WebP up to 6000 × 6000 pixels and 20 megapixels. Express checks the owner session and origin, decodes and re-encodes the image, then sends it to ImgBB. The returned dimensions and file size describe the prepared image. ImgBB URLs are public, even while the asset is unattached. Upload only images intended for public display. Keep original certificate files out of ImgBB.

Successful uploads insert a `media_assets` record with `attachmentState: 'unattached'`. Future CMS save handlers should validate the asset’s ownership and purpose before attaching it. An abandoned upload or failed CMS save leaves the asset unattached and the existing CMS reference intact. Replacements and removals in the uploader only change the form selection. A provider success followed by a failed metadata insert, or a provider timeout after ImgBB accepts the upload, can leave an untracked image. Handle those cases through private ImgBB account reconciliation until there is an approved cleanup process. Do not automatically delete uploads on retry or replacement. Provider deletion URLs are discarded.

## Projects CMS rollout

Run these commands from the backend directory using the normal MongoDB configuration. Project insertion requires the configured database to be `brinto-portfolio` and a transaction-capable Atlas deployment.

- `node scripts/prepare-projects.js --dry-run` is read-only. It reports the collection count and index status, validates the three approved source entries, and previews which documents are missing or already present.
- `node scripts/prepare-projects.js --apply-index` prepares only the unique `{ slug: 1 }` index with simple collation. It may create an empty `projects` collection.
- `node scripts/prepare-projects.js --apply` creates that index if needed and inserts only the missing approved documents in one transaction. Run this after production approval. There is no need to run `--apply-index` first.

The content migration checks the approved source fingerprint, validates each record, and checks existing ObjectIds, slugs, content, and index definitions. A conflict or unrelated project stops the migration. Matching documents are skipped, and the script never updates or deletes documents. The index is created before the insert transaction and remains if insertion fails.

After applying, review the inserted and skipped counts and the three verified slugs. Run `--dry-run` to confirm all three are present. Verify that `GET /api/projects` returns HTTP 200, `Cache-Control: no-store`, and BookNook, Smart Medical Image Diagnosis System with Explainable AI, and Famenoor Store in that order.

## Certifications API

The API uses the existing `certifications` collection and the same-origin `/api` rewrite. The Certifications Admin routes use the existing Better Auth owner session and trusted-origin check. All routes return `Cache-Control: no-store`.

| Method and path | Result |
| --- | --- |
| `GET /api/certifications` | Published summaries as `{ items, page, limit, total }`. Supports `category`, `page` and `limit`, defaults to 12 per page, and sorts by `displayOrder`, featured first on ties, then ObjectId. |
| `GET /api/certifications/:id` | Published `{ item }` with full description and any public verification link or opted-in credential ID. Invalid IDs and unavailable records return 404. |
| `GET /api/admin/certifications` | Owner list with the same pagination envelope and collection-wide `countsByStatus`. Also supports `q` and `status`, defaults to 5 per page, and sorts by most recently updated. |
| `GET /api/admin/certifications/:id` | Owner `{ item }` with an `ETag` for editing. |
| `POST /api/admin/certifications` | Creates a draft and returns 201 with `{ item }` and `ETag`. A matching idempotent replay returns 200. |
| `PATCH /api/admin/certifications/:id` | Updates allowlisted fields and returns the updated `{ item }` and `ETag`. |
| `PATCH /api/admin/certifications/:id/status` | Accepts `{ status }` with `draft`, `published`, or `archived`. Publishing requires a title, issuer, category and a valid date combination. |
| `DELETE /api/admin/certifications/:id` | Deletes one certificate and returns 204. It leaves media intact. |

Title and issuer are required. Categories are `cloud`, `data`, `web-development`, `ai-ml`, `programming`, `cybersecurity`, `tools`, and `other`. A draft may omit its category. Optional fields are description, issue and expiration dates, credential ID, verification URL, and image. Dates use `YYYY-MM-DD`; send `null` to clear a date and an empty string to clear optional text. Credential IDs are private unless `showCredentialId` is explicitly true and are only returned on public detail. `featured` and `showCredentialId` default to false. `displayOrder` defaults to the next order (starting at zero and capped at 1,000,000). Explicit ordering accepts integers from -1,000,000 to 1,000,000.

Upload only approved public previews using the existing `certification-thumbnail` purpose. To attach an image, supply `image: { assetId, altText? }`. Express reads metadata from an asset of that purpose owned by the session user. Omit `image` to keep the current association, or send `image: null` to remove it. Public images expose only `imageUrl`, `width`, `height`, `mimeType`, and `altText`. The API does not delete ImgBB images.

For a create submission, send an `Idempotency-Key` such as a UUID and reuse it for retries with the same payload. A matching retry returns the existing record, and reuse with a different payload returns 409. Keys are scoped to the owner and retained for the life of that record. For updates, publication changes, and deletes, send the last returned `ETag` as `If-Match` to reject stale form edits with 409. The server also checks the record version atomically during mutations. Owner requests with invalid IDs return 400; field validation returns 422 with `fields`.

No rollout index is created by startup. The automatic ObjectId index covers details, mutations, and keyed create retries. For a later approved rollout, consider `{ status: 1, displayOrder: 1, featured: -1, _id: 1 }` for the primary public listing. Evaluate query plans with representative volume before adding category-specific or Admin ordering indexes. Literal substring search does not use a standard ascending `searchText` index efficiently.

## Resume and CV files

The owner can save independent PDF files under `/admin/resume`. The existing `portfolio_settings` collection stores the two current PDFs and their publication flags. Each upload replaces only its selected document. New documents start hidden, and replacing an existing document retains its visibility. The system keeps the current file only.

`GET /api/documents` returns enabled PDF metadata. `GET /api/documents/:kind/view` and `/download` use the current enabled file, with inline and attachment dispositions respectively. Owner-only equivalents under `/api/admin/documents` can access hidden files. Upload uses `PUT /api/admin/documents/:kind` with `Content-Type: application/pdf`, an encoded `X-Document-Filename`, and a maximum 1 MiB body. The JSON `PATCH` endpoint accepts `{ enabled }`, and `DELETE` removes the selected document. These routes use the existing owner and origin checks and send `Cache-Control: no-store`.

Allow 1 MiB PDF request bodies through the production proxy. Choose only owner-reviewed public PDFs. Files saved by the previous local demo need to be selected again in Admin. There is no automatic production migration or external file provider.

## Provision the owner

Confirm the target database and `OWNER_EMAIL` before running this command. The CLI creates a Better Auth credential account with a verified owner email through a server-only call. The HTTP app leaves email registration disabled and does not load the admin plugin. The command refuses to replace an existing account.

From this folder in PowerShell 7.2 or later, enter a unique password of 12–128 characters from your password manager. The masked input is piped to the process and does not appear in the command line.

```powershell
Read-Host -MaskInput 'Owner password' | npm run --silent owner:provision
```

After provisioning, use Better Auth's `signIn.email` from the frontend client or call its same-origin endpoint `POST /api/auth/sign-in/email`. Then check `GET /api/admin/session` with the resulting cookie.
