# Private Posts and Sharing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add private posts, independent expiring/limited/revocable share links, a superadmin universal password, and superadmin-equivalent MCP access to private posts.

**Architecture:** Add `posts.is_private`, `post_shares`, and `settings` via migration v5. Keep all share/unlock/credential logic in two new modules (`lib/privateAccess.js`, `services/privateShares.js`). Public HTTP/API queries filter private posts; admin pages, API, and MCP authenticate as superadmin (or admin) and can manage private posts. Share redemption uses a conditional atomic `UPDATE` and a 15-minute sliding server-session unlock.

**Tech Stack:** Node.js 20+, Express, EJS, sql.js, bcrypt, express-session, node:test, MCP SDK.

**Spec:** `docs/superpowers/specs/2026-12-29-private-posts-sharing-design.md`

## Global Constraints

- Only `published=1 AND is_private=1 AND deleted_at IS NULL` posts are shareable private articles.
- Database content remains plaintext; locked pages never include title/excerpt/content/tags/cover.
- Share token and universal password are stored as bcrypt hashes; full share URL is shown once after create/regenerate; admin share/settings pages use `Cache-Control: no-store`.
- Share/token timestamps are ISO 8601 UTC strings; shared/unlock/universal TTL is exactly 15 minutes sliding.
- `POST /api/posts` create defaults `is_private=0`; `PUT /api/posts/:id` omitting `is_private` preserves existing value; explicit `false/0` clears it.
- Share redemption: when session is already unlocked for the post (per-post or master), skip share status/use checks and do not increment `use_count`; token must still match.
- All `/s/*`, `/private/unlock`, private `/post/:id`, `GET /admin/posts/:id/shares` and `/admin/settings` responses use `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex, nofollow`.
- All `/admin/mcp*` routes require `superadmin`; MCP token implies superadmin data view, while `readonly` token still cannot call write tools.
- Public routes/API/stats must never expose private posts; MCP and admin views include private posts.

## Review Focus

1. **Locked-page leakage:** direct private `/post/:id` and invalid `/s/:code` responses must not contain any post title, excerpt, content, tags, or cover image, and must use the same generic failure page for every share failure cause.
2. **No silent privacy downgrade:** updating a private post via API/MCP/editor without `is_private` must not turn it public; only explicit false/0 does.
3. **Expiry/use race and boundary:** `expires_at <= now` is expired; `use_count >= max_uses` is exhausted; two concurrent redemptions of a `max_uses=1` link must yield exactly one success.
4. **Session unlock bypass:** already-unlocked per-post or master session must skip use_count increment and not be blocked by an exhausted/expired link (provided share record, active private post, and token are valid). Expired unlock (>15 min) must re-lock.
5. **MCP/public boundary:** MCP `list_posts`/`get_post`/`list_tags`/`stats`/resources include private posts and drafts, while public `/api/posts`, pages, tags, and feed still hide them; non-superadmin cannot reach `/admin/mcp*` routes.

---

### Task 1: Migration v5, superadmin bootstrap, and post `is_private` service support

**Files:**
- Modify: `database/migrations.js`, `database/init.js`, `services/posts.js`, `services/stats.js`
- Test: `test/private-migration.test.js` (new), existing `test/db.test.js` if assumptions break

**Interfaces:**
- Produces `posts.is_private` (SQLite INTEGER 0/1), `post_shares(id, post_id, share_code UNIQUE, token_hash, expires_at, max_uses, use_count, revoked_at, created_at, created_by, last_used_at)`, `settings(key PK, value, updated_at, updated_by)`.
- `postsService.normalizePrivate(value): 0|1|undefined`
- `postsService.listForAdmin({ page, limit, category, visibility }): { posts, pagination }` (`visibility`: `all|public|private|draft`; active non-deleted posts).
- `postsService.getActiveBySlug(slug): post|null` (any active post by slug).
- `postsService.listAdminTags(): [{ id, name, post_count }]` (all active posts).
- `statsService.getAdminStats(): { postCount, draftCount, deletedCount, privateCount, tagCount, viewTotal, charTotal, noteCount, lastUpdated }`.
- Public `listPublished`, `getPublishedBySlug`, `listTags`, `getSiteStats` exclude `is_private=1`.

**Steps:**
- [ ] Add migration v5: idempotent `ALTER TABLE posts ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0`; create tables/indexes; promote existing users to `superadmin`; keep migration `ensureAdminUser` inserting `role='superadmin'`.
- [ ] Update `rowToPost` to map `is_private` (column index 14), `normalizeForWrite` to carry optional `isPrivate`, create/update SQL and default semantics, `upsertBySlugTx` preserves existing privacy, purge deletes `post_shares`.
- [ ] Update public queries in `services/posts.js` and `services/stats.js`; add admin list/get/tags/stats functions.
- [ ] Write and run migration/service tests:
  - fresh DB has v5 schema and admin role `superadmin`;
  - public list/slug/tags/stats hide a published private post;
  - create default public; update without `is_private` preserves 1; explicit false sets 0;
  - `listForAdmin` visibility filters and `getActiveBySlug` returns private/draft;
  - purge removes shares rows.
- [ ] Run `node --test test/private-migration.test.js test/db.test.js` and commit.

### Task 2: Session unlock helper and credential service

**Files:**
- Create: `lib/privateAccess.js`, `services/privateShares.js`
- Test: `test/private-shares.test.js` (new), `test/private-access.test.js` (new)

**Interfaces:**
- `privateAccess.UNLOCK_TTL_MS === 15 * 60 * 1000`
- `privateAccess.isMasterUnlocked(req, now?)`, `isPostUnlocked(req, postId, now?)`, `isArticleUnlocked(req, postId, now?)`, `grantPostUnlock(req, postId, now?)`, `grantMasterUnlock(req, now?)`, `refreshArticleAccess(req, postId, now?)` (returns bool; extends active expiry by 15 min).
- `privateShares.generateShareToken()`, `createShare(postId, { token?, expiresAt?, maxUses?, createdBy? }, { now? }): { id, postId, shareCode, token, path, expiresAt, maxUses, createdAt }`
- `privateShares.getShareById(shareId): raw share record | null` (includes `post_id`).
- `privateShares.listShares(postId, { now? }): [{ ...safe fields, status: 'active'|'revoked'|'expired'|'exhausted'|'invalid' }]` (never exposes `token_hash`).
- `privateShares.redeemShare({ code, token, isUnlocked?, now? }): { ok: true, postId, charged: boolean } | { ok: false, reason: 'invalid' }`
- `privateShares.revokeShare(shareId, { now? }): boolean`
- `privateShares.regenerateShareToken(shareId, { token?, now? }): { ok: true, postId, shareCode, token, path } | { ok: false, reason: 'not-found'|'revoked' }`
- `privateShares.hasUniversalPassword()`, `getUniversalPasswordHash()`, `setUniversalPassword(password, { updatedBy? }): Promise<void>`, `clearUniversalPassword(): Promise<boolean>`, `verifyUniversalPassword(password): Promise<boolean>` (key `universal_private_password_hash`; bcrypt; min length `config.auth.minPasswordLength || 6`, UTF-8 ≤ 72 bytes; throw `VALIDATION` errors).

**Steps:**
- [ ] Implement `lib/privateAccess.js` with injectable `now`, lazy cleanup, sliding refresh.
- [ ] Implement `services/privateShares.js` with random code/token, bcrypt hashing, ISO timestamps, expiry/maxUses validation, conditional atomic UPDATE on redemption, and universal password storage.
- [ ] Tests:
  - access helper: grant per-post/master, sliding refresh with injected now, expiry at >15 min, invalid entries ignored;
  - create custom/auto token, path encoding, custom validation errors, invalid/expired maxUses;
  - redeem valid once (`charged:true`), wrong token/expired/revoked/exhausted invalid, `max_uses=1` concurrent redemption yields one success;
  - already-unlocked (`isUnlocked` true) skips status/use checks and does not increment;
  - revoke and regenerate semantics; universal password set/verify/clear and min length validation.
- [ ] Run `node --test test/private-shares.test.js test/private-access.test.js` and commit.

### Task 3: Auth roles, rate limiter, and public/share routes with lock pages

**Files:**
- Modify: `middleware/auth.js`, `middleware/rateLimit.js`, `config/loader.js`, `routes/public.js`, `routes/admin.js` (login role), `routes/api.js` (login role), `views/private-locked.ejs` (new), `views/share-invalid.ejs` (new), `views/post.ejs`
- Test: `test/private-routes.test.js` (new)

**Interfaces:**
- `requireSuperadmin(req,res,next)` (401/403 JSON) and `requireSuperadminView(req,res,next)` (redirect login / 403 text).
- `unlockLimiter` from `middleware/rateLimit.js` (defaults 20 / 15 min, config security.rateLimit.unlock*).
- Public `GET /s/:code` (query `token`) → 303 `/post/:id` or 404 `share-invalid`.
- Public `GET /post/:id` private branch → 403 `private-locked` or normal private post.
- Public `POST /private/unlock` (`postId`, `password`, `_csrf`) → 303 `/post/:id` or 403 lock page.

**Steps:**
- [ ] Add role storage in both login handlers; add superadmin middleware and unlock limiter/config defaults.
- [ ] Add public filtering in `routes/public.js` (`fetchPublishedPosts`, `countPublished`, `fetchHotPosts`, tags query, random) and private branch in `/post/:id` (headers, locked render, unlock refresh, no prev/next for private, meta robots via template).
- [ ] Add `/s/:code` redemption and `/private/unlock` routes with headers, CSRF (`generateToken` on locked page + `csrfProtect` on POST), rate limiter, generic failure page.
- [ ] Create locked/invalid templates; update `post.ejs` headExtra for private noindex.
- [ ] Tests: public pages/API/feed/random/search/tags hide private; private direct view 403 hides title/content; headers on `/s/*` and private post; unlock with universal password; wrong password; 15 min expiry (helper unit tested); share link redeem redirects, refresh in same session no extra use, invalid/expired/revoked shows generic 404; public pages still no session cookie.
- [ ] Run `node --test test/private-routes.test.js test/api.test.js` and commit.

### Task 4: Admin share management, universal password settings, editor/dashboard UI

**Files:**
- Modify: `routes/admin.js`, `views/admin-dashboard.ejs`, `views/admin-editor.ejs`
- Create: `views/admin-shares.ejs`, `views/admin-settings.ejs`
- Test: `test/private-admin.test.js` (new), update `test/admin-mcp.test.js`

**Interfaces:**
- `GET /admin/posts/:id/shares` (auth, no-store), `POST /admin/posts/:id/shares` (`token?`, `expires_at?`, `max_uses?`), `POST /admin/shares/:shareId/revoke`, `POST /admin/shares/:shareId/regenerate-token`.
- `GET /admin/settings`, `POST /admin/settings/universal-password` (`password`, `confirmPassword`), `POST /admin/settings/universal-password/clear` — all superadmin only.
- Dashboard locals pass `role`; editor checkbox `is_private`; editor JS sends explicit boolean.

**Steps:**
- [ ] Implement admin share routes with CSRF/auth and one-time session flash `shareLinkFlash`; parse datetime-local/blank values; reject non-shareable posts.
- [ ] Implement settings routes (superadmin only, hashed password, clear, query messages).
- [ ] Update dashboard status (`DRAFT`/`PRIVATE`/`PUBLISHED`), share link, superadmin-only nav links; update editor form and JS to send `is_private` explicitly false when unchecked.
- [ ] Create share/settings templates (blueprint style, copy button, no-store headers set server-side).
- [ ] Restrict all `/admin/mcp*` routes to `requireSuperadminView`.
- [ ] Tests: editor/API create/update is_private & omission preserve; share create shows URL once in flash, list hides token; revoke/regenerate; non-superadmin 403 on settings and MCP admin routes; superadmin can set/clear universal password; share/settings pages no-store; CSRF required.
- [ ] Run `node --test test/private-admin.test.js test/admin-mcp.test.js` and commit.

### Task 5: MCP superadmin-equivalent private post CRUD

**Files:**
- Modify: `mcp/server.js`
- Test: `test/mcp-private.test.js` (new), existing `test/mcp.test.js`

**Interfaces:**
- `list_posts` adds optional `visibility: 'all'|'public'|'private'|'draft'` (default all) and uses `postsService.listForAdmin`.
- `get_post` uses `postsService.getActiveBySlug`; `list_tags` uses `listAdminTags`; `stats` uses `getAdminStats`; resources use admin views.
- `create_post`/`update_post` schemas accept optional `is_private`; update merge includes it (`patch.is_private !== undefined ? patch.is_private : Boolean(existing.is_private)`).
- Existing readonly token behavior unchanged.

**Steps:**
- [ ] Update MCP tool schemas/descriptions/handlers/resources as above.
- [ ] Tests: admin token can list all/public/private/draft visibility, get private/draft by slug, create/update private via is_private (and preserve when omitted), update private content, delete/restore private; readonly token can read private but write tool rejected; public `/api/posts` still hides private; stats/resources include privateCount/private content appropriately.
- [ ] Run `node --test test/mcp-private.test.js test/mcp.test.js` and commit.

### Task 6: Full verification and final review

- [ ] Run `npm test` (all tests pass).
- [ ] Run a manual smoke check via temp DB/script or route test: create private post → locked 403 → create share → redeem → visible → lock after expiry via unit → revoke; universal password flow; non-superadmin forbidden MCP/settings; MCP list/get/update private.
- [ ] Review spec sections 1–17 against implementation; fix gaps; commit final changes.
