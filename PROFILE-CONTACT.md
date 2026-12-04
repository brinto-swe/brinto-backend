# Profile and contact inbox

The browser uses the Next.js same-origin rewrite. Express owns MongoDB access.
All routes return `Cache-Control: no-store`. Admin routes use the existing
verified-owner session and trusted-origin mutation checks.

| Method and route | Contract |
| --- | --- |
| `GET /api/profile` | Returns `{ profile }` with approved public text, HTTPS social destinations, and public image metadata. |
| `GET /api/admin/profile` | Returns the editable public profile and the selected image asset ID. |
| `PATCH /api/admin/profile` | Updates only submitted fields. Send an empty string to clear text, `image: { assetId }` to select an owner-owned profile upload, or `image: null` to remove the association. |
| `POST /api/contact` | Accepts JSON with `name`, `email`, `subject`, and `message`. Optional `website` is a honeypot and must be empty. A successful insert returns 201 and `{ received: true }`. |
| `GET /api/admin/messages` | Returns `{ items, total, page, limit }`, with 12 newest-first rows per page. Supports literal `q` search and `status=read\|unread\|archived`. Default scope is the inbox. |
| `GET /api/admin/messages/summary` | Returns total including archived records, unread inbox count, and up to five recent inbox summaries. |
| `GET /api/admin/messages/:id` | Returns `{ message }` with the full body. |
| `PATCH /api/admin/messages/:id` | Atomically sets submitted `read` and/or `archived` booleans. |
| `DELETE /api/admin/messages/:id` | Permanently deletes a single record and returns 204. |

MongoDB stores the singleton as `portfolio_settings._id = "public-profile"` with
the approved profile fields, optional image metadata, and BSON creation/update
dates. Resume and CV use separate IDs. Enquiries use `messages` with a BSON
ObjectId, sender name and email, subject, message, read/archive booleans, and a
BSON creation date. No automatic migration from browser demo records runs.
MongoDB creates the collection on the first authorized application write if
needed. No manual collection or index change is required for initial low-volume
use. If the inbox grows, review query plans and seek separate approval before
adding a compound index for archive state and newest-first sorting. Regex search
is literal substring matching.

Contact submission requires the configured `PUBLIC_ORIGIN`, caps the JSON
body at 20 KiB, normalizes fields, and needs no session. Each Express process
accepts at most 60 trusted-origin attempts and three valid submissions per
normalized sender address in a ten-minute window. These limits reset on restart
and are independent across instances. Rotate addresses cannot bypass the shared
budget in one process. The shared budget can temporarily limit legitimate
traffic. For a multi-instance rollout, review trusted ingress rate limiting
rather than trusting arbitrary forwarded client IP headers. The honeypot and
rate limits reduce simple spam. Email delivery is outside this workflow.

Use the existing MongoDB configuration, public origin, Next backend origin, and
Better Auth settings. Profile image upload uses the existing server-only ImgBB
key and accepts public images. The profile save copies metadata from
`media_assets`. Replacement and removal leave remote assets intact.

## Public social contacts

The profile also accepts `discord` (HTTPS), `qqNumber` (digits stored as
text), and `whatsappPhone` (phone text). The two numbers are public. A
WhatsApp icon requires a saved QR image, and a QQ icon requires a number.

Use the existing image uploader with purpose `whatsapp-qr` or `wechat-qr`.
Send `whatsappQr: { assetId }` or `wechatQr: { assetId }` to attach a QR.
The asset must belong to the owner and match the requested field's purpose.
Send `null` to clear one QR, an empty string to clear a text field, or omit a
field to preserve it. The public QR projection contains `imageUrl`,
`width`, `height`, and `altText`. Replacement or removal changes the
profile reference. Existing ImgBB URLs remain public.
