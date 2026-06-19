# API Optimization Design — 2026-06-19

## Goal

Targeted improvements to the API layer of `alog` (Hono-based blog API on Cloudflare Workers/D1/R2). Strategy: precise, low-risk fixes only — no sweeping refactors.

## Out of Scope

- Splitting `db.ts` into multiple modules (Plan B territory)
- Replacing KV-based rate limiter with Durable Objects (cost not justified)
- Introducing a schema validation library (e.g., Zod) — zero-dependency stays
- `parseId` returning `null` vs `0` (current falsy pattern works; change is risky for low value)

---

## Section 1: Security Fixes

### 1.1 Dynamic SQL Column Whitelist for `updatePost` / `updateChannel`

**Files**: `src/lib/db.ts:640-652` (`updatePost`), `src/lib/db.ts:706-715` (`updateChannel`)

**Problem**: Column names from `Object.entries(data)` are interpolated directly into SQL. The functions are exported and accept `Partial<...>` types, which only enforce TypeScript shape at compile time but provide no runtime guard. Any future caller passing user-controlled keys would have an SQL injection vector.

**Fix**: Define module-level constants `ALLOWED_POST_COLUMNS` and `ALLOWED_CHANNEL_COLUMNS` as readonly arrays of column names. In each function, filter `Object.entries(data)` to keep only entries whose key is in the whitelist. Unrecognized keys are silently dropped (matches current behavior for unknown data).

**Acceptance**: Adding an arbitrary new key (e.g. `{ evil: "x" }`) to `updatePost` data does not produce a column `evil = ?` in the generated SQL.

### 1.2 Stop Leaking Internal Error Messages on 500

**File**: `src/lib/api/errors.ts:65`

**Problem**: When `handleError` catches a non-`ApiError`, it returns `err.message` verbatim to the client. Library errors can leak file paths, SQL fragments, or other internal details.

**Fix**: Always return the generic string `'Internal server error'` for 500s. Log the original error to `console.error` so it remains available in Cloudflare Logs/Logpush.

**Acceptance**: An arbitrary `throw new Error('DB file /var/secrets.db not found')` in a route handler returns `{"error":"Internal server error","code":"INTERNAL","details":null}` to the client. The original message appears in the worker's stdout/stderr logs.

### 1.3 Admin Search LIKE Escaping

**File**: `src/lib/db.ts:733-737`

**Problem**: Admin search builds `LIKE '%${search}%'` without escaping `%`, `_`, or `\`. `searchPosts` (the public version, line 359) already escapes these. Inconsistent, and admins can craft wildcard queries that match unexpectedly.

**Fix**: Extract the existing escape pattern from `searchPosts` into a shared `escapeLike(s: string): string` helper in `validate.ts`. Use it in both `searchPosts` and `getAdminPosts`.

**Acceptance**: Searching for `50%` in admin matches literal `50%`, not "starts with 50". Searching for `_` matches literal `_`, not "any single char".

### 1.4 Slug Uniqueness Check in Admin POST

**File**: `src/lib/api/routes/admin/posts.ts:57`

**Problem**: Admin POST creates posts via `renderAndSavePost` without a slug uniqueness check. Concurrent admin requests with the same slug either get a generic 500 (unique constraint violation) or silently overwrite. `v1/posts.ts:62-65` already does this check.

**Fix**: Before calling `renderAndSavePost`, query `posts` for the slug. If found and not soft-deleted, return `errorResponse(c, 'SLUG_EXISTS', ...)`. Extract the slug check into a shared `assertSlugAvailable(db, slug): Promise<void>` helper since both admin and v1 POST use it.

**Acceptance**: Two parallel admin requests with the same slug → first succeeds, second returns 409 with code `SLUG_EXISTS`.

---

## Section 2: Performance Fixes

### 2.1 `syncPostTags` Batch Insert

**File**: `src/lib/db.ts:658-671`

**Problem**: For N tags, performs 2N sequential round-trips (INSERT tag, SELECT tag) plus N more for post_tags relations. 10 tags = 30 sequential DB calls.

**Fix**: Two-phase batch:
- **Phase 1**: Collect `INSERT OR IGNORE INTO tags` statements for all tag names. Run via `db.batch()`. Then run a single `SELECT id, slug FROM tags WHERE slug IN (...)` to get all IDs at once.
- **Phase 2**: Collect `INSERT OR IGNORE INTO post_tags` for the (postId, tagId) pairs. Run via `db.batch()`.

**Acceptance**: A post with 10 tags performs a constant 3 D1 round-trips (was 30). The result is identical (same tags and post_tags rows created).

### 2.2 `getArchive` / `getApprovedComments` Map Grouping

**Files**: `src/lib/db.ts:427-430` (`getArchive`), `src/lib/db.ts:478-484` (`getApprovedComments`)

**Problem**: `Array.find` inside a loop is O(n²). Latent — fine at small scale, problematic at large archives / busy comment threads.

**Fix**:
- `getArchive`: build `Map<string, Group>` keyed by `ym`, push posts into the corresponding bucket. O(n).
- `getApprovedComments`: separate top-level and replies with single filters (already O(n)), then build `Map<number, Comment[]>` for replies. Populate each top-level comment's `replies` array via map lookup. O(n).

**Acceptance**: For 500 comments on a post, server-side execution time drops noticeably. For 200 archive entries, similar improvement.

### 2.3 `incrementClaps` Batch

**File**: `src/lib/db.ts:518-548`

**Problem**: UPSERT → UPDATE posts → SELECT posts runs sequentially.

**Fix**: Run UPSERT and UPDATE in a single `db.batch([...])`. Keep SELECT after the batch (need to read back final count for the client response).

**Acceptance**: Reduces round-trips from 3 to 2. Output value identical.

---

## Section 3: Deduplication

### 3.1 `parseSeoKeywords` Helper

**New**: Add to `src/lib/api/validate.ts`

```typescript
export function parseSeoKeywords(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim().slice(0, 500);
  return trimmed || undefined;
}
```

**Replaces 7 occurrences**:
- `src/lib/api/routes/admin/posts.ts:95`
- `src/lib/api/routes/admin/posts-translations.ts:74`
- `src/lib/api/routes/v1/posts.ts:75`
- `src/lib/api/routes/v1/posts.ts:132`
- `src/lib/api/routes/v1/posts-translations.ts:43`
- `src/lib/api/helpers/posts.ts:87`
- `src/lib/api/helpers/posts.ts:154`
- `src/lib/api/helpers/posts.ts:169`

**Acceptance**: All 8 locations use `parseSeoKeywords(body.seo_keywords)`. Identical output to current inline logic.

### 3.2 `buildPostBody` Factory

**New**: Add to `src/lib/api/helpers/posts.ts`

```typescript
export function buildPostBody(
  body: Record<string, unknown>,
  existingCoverKey: string | null,
): PostBody {
  return {
    title: typeof body.title === 'string' ? body.title.trim() : '',
    slug: typeof body.slug === 'string' ? body.slug.trim() : '',
    channel: typeof body.channel === 'string' ? body.channel.trim() : '',
    content_md: typeof body.content_md === 'string' ? body.content_md : '',
    excerpt: typeof body.excerpt === 'string' ? body.excerpt.trim() : '',
    seo_keywords: parseSeoKeywords(body.seo_keywords),
    cover_key: 'cover_key' in body
      ? (typeof body.cover_key === 'string' ? body.cover_key : null)
      : existingCoverKey,
    featured: asBoolInt(body.featured),
  };
}
```

**Replaces**:
- `src/lib/api/routes/admin/posts.ts:102-113` (POST)
- `src/lib/api/routes/v1/posts.ts:67-76` (POST)
- `src/lib/api/routes/v1/posts.ts:124-133` (PUT, where `current.cover_key` is the fallback)

**Acceptance**: All three locations call `buildPostBody(body, existingCoverKey)` and produce identical PostBody shapes.

### 3.3 Use Existing `pick()` in v1/posts.ts

**File**: `src/lib/api/routes/v1/posts.ts:107-111`

**Problem**: Manual loop re-implements `pick()` from `validate.ts`. `pick` is already imported in `admin/posts.ts:12` but unused.

**Fix**: Replace the loop with `pick(body, ALLOWED_KEYS)`.

**Acceptance**: Identical whitelist behavior with less code.

---

## Section 4: Validation Gaps

### 4.1 Public Comment `parent_id` Existence Check

**File**: `src/lib/api/routes/public/comments.ts:57-58`

**Problem**: Any `parent_id` is accepted. A user can supply `parent_id: 99999` and create an orphan reply.

**Fix**: When `parent_id` is provided, query the DB to confirm a comment with that id exists and has the same `post_id`. If not, return `errorResponse(c, 'INVALID_PARENT_ID', ...)` (new error code, added to `errors.ts`).

**Acceptance**: Posting a reply with `parent_id: 99999` returns 400 with code `INVALID_PARENT_ID`.

### 4.2 Admin Comment Existence Check

**File**: `src/lib/api/routes/admin/comments.ts:45, 53`

**Problem**: PUT/DELETE by id with no existence check. Missing comments silently return `{ ok: true }`.

**Fix**: Before UPDATE/DELETE, SELECT to confirm the comment exists. If not, return 404 with code `NOT_FOUND`.

**Acceptance**: PUT `/api/admin/comments/99999` returns 404.

### 4.3 Admin GET Posts `status` Validation

**File**: `src/lib/api/routes/admin/posts.ts:24`

**Problem**: `status` query param is cast to `PostStatus` without validation. Invalid status returns empty results silently.

**Fix**: If `status` is provided, check it against the set of valid statuses (`'draft' | 'published' | 'scheduled'`). Invalid values return 400 with code `INVALID_STATUS`.

**Acceptance**: `GET /api/admin/posts?status=garbage` returns 400, not an empty list.

### 4.4 Revision Insert Error Logging

**File**: `src/lib/api/routes/admin/posts.ts:85`

**Problem**: `.catch(() => {})` silently swallows revision insert failures — no observability into data loss.

**Fix**: Replace with `.catch((e) => console.error('post revision insert failed:', e))`. The original behavior (continue without throwing) is preserved.

**Acceptance**: A failing revision insert produces a log entry in Cloudflare Logs without breaking the post update.

---

## Files Affected

**Modified (8)**:
- `src/lib/api/errors.ts` — add `INVALID_PARENT_ID` code, stop leaking error.message
- `src/lib/api/validate.ts` — add `parseSeoKeywords`, `escapeLike`, fix dead `pick` import reference
- `src/lib/db.ts` — column whitelists, batch sync, Map grouping, LIKE escaping, batched incrementClaps
- `src/lib/api/middlewares/auth.ts` — no change (was clean)
- `src/lib/api/routes/admin/posts.ts` — slug check, status validation, buildPostBody, parseSeoKeywords, error logging, remove dead `if (old)`
- `src/lib/api/routes/admin/comments.ts` — existence checks
- `src/lib/api/routes/admin/posts-translations.ts` — parseSeoKeywords
- `src/lib/api/routes/public/comments.ts` — parent_id existence, error order
- `src/lib/api/routes/v1/posts.ts` — buildPostBody, parseSeoKeywords, pick, assertSlugAvailable
- `src/lib/api/routes/v1/posts-translations.ts` — parseSeoKeywords
- `src/lib/api/helpers/posts.ts` — add buildPostBody, assertSlugAvailable, parseSeoKeywords usage, dedupe upsert block

**No changes**:
- `src/lib/api/app.ts` (clean)
- `src/lib/api/middlewares/auth.ts` (clean)
- `src/lib/r2.ts` (clean)
- `src/lib/ratelimit.ts` (known KV limitation documented but not fixed)
- `src/lib/turnstile.ts` (not in scope)

---

## Estimated Effort

~14 files, ~200 net lines of meaningful changes. All backward-compatible.

## Risk Assessment

**Low**. Every change is:
- Localized to one function or one route handler
- Backward-compatible at the API contract level (same request/response shapes)
- Covered by existing Cloudflare Workers test deployment workflow

No database migrations, no breaking changes to auth, no changes to error code names (only one new code added: `INVALID_PARENT_ID`).