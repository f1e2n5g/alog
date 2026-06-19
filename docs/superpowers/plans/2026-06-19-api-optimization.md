# API Optimization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Apply 14 targeted fixes from the 2026-06-19 API optimization design (security, performance, deduplication, validation) without introducing new test infrastructure or schema libraries.

**Architecture:** Pure code changes — new helpers in `validate.ts` and `helpers/posts.ts`, defensive filters in `db.ts`, small in-place fixes in route handlers. All backward-compatible at the API contract level.

**Tech Stack:** Astro 5, Hono 4, TypeScript, Cloudflare D1 (via `@cloudflare/workers-types`)

**Verification mechanism:** This project has no test framework set up. Each task verifies via:
1. `npx tsc --noEmit` — type check
2. Final `npm run build` — Astro build

The repo has no `tests/` directory and no test script in `package.json` — we deliberately do not introduce one (out of scope per spec).

---

## File Map

**New helpers (added to existing files):**
- `src/lib/api/validate.ts` — add `parseSeoKeywords()`, `escapeLike()`
- `src/lib/api/helpers/posts.ts` — add `buildPostBody()`, `assertSlugAvailable()`

**Modified files (11):**
- `src/lib/api/errors.ts`
- `src/lib/api/validate.ts`
- `src/lib/api/helpers/posts.ts`
- `src/lib/db.ts`
- `src/lib/api/routes/admin/posts.ts`
- `src/lib/api/routes/admin/comments.ts`
- `src/lib/api/routes/admin/posts-translations.ts`
- `src/lib/api/routes/public/comments.ts`
- `src/lib/api/routes/v1/posts.ts`
- `src/lib/api/routes/v1/posts-translations.ts`
- `src/lib/api/routes/v1/channels.ts` (read-only references `updateChannel` indirectly — no change expected)

**No changes:**
- `src/lib/api/app.ts`, `src/lib/api/middlewares/auth.ts`, `src/lib/r2.ts`, `src/lib/ratelimit.ts`, `src/lib/turnstile.ts`

---

## Task 1: Add `parseSeoKeywords` and `escapeLike` to `validate.ts`

**Files:**
- Modify: `src/lib/api/validate.ts`

- [ ] **Step 1: Add the two helpers**

Append the following to the bottom of `src/lib/api/validate.ts` (after `asBoolInt`):

```typescript
/** 將任意值正規化成 SEO keywords 字串（最多 500 字；空字串回傳 undefined） */
export function parseSeoKeywords(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim().slice(0, 500);
  return trimmed || undefined;
}

/** 跳脫 LIKE 模式字元：%、_、\。搭配 SQL `ESCAPE '\\'` 使用。 */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => '\\' + m);
}
```

- [ ] **Step 2: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/lib/api/validate.ts
git commit -m "feat(api): add parseSeoKeywords and escapeLike helpers"
```

---

## Task 2: Stop leaking internal error messages in `errors.ts`

**Files:**
- Modify: `src/lib/api/errors.ts`

- [ ] **Step 1: Replace `handleError` to stop leaking**

In `src/lib/api/errors.ts`, replace the entire `handleError` function (lines 58-66):

```typescript
/** 給 app.onError 用的轉接器：把任意 Error 轉成統一信封 */
export function handleError(err: unknown, c: Ctx): Response {
  if (err instanceof ApiError) {
    return errorResponse(c, err.code, err.message, err.status, err.details);
  }
  // 記錄完整錯誤（含 stack）到 console，方便 Cloudflare Logs/Logpush 取用；
  // 但對外只回通用訊息，避免洩漏檔案路徑、SQL 片段等內部細節。
  console.error('[api] unhandled error:', err);
  return errorResponse(c, 'INTERNAL', 'Internal server error', 500);
}
```

- [ ] **Step 2: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/lib/api/errors.ts
git commit -m "fix(api): stop leaking internal error messages to clients"
```

---

## Task 3: Add SQL column whitelists to `updatePost` and `updateChannel`

**Files:**
- Modify: `src/lib/db.ts`

- [ ] **Step 1: Add the whitelist constants near the top of `db.ts`**

Find a good location — right before the `updatePost` function definition (around line 635). Insert these two constants:

```typescript
/** `updatePost` 允許更新的欄位白名單（防止 SQL 注入 + 防止誤改 created_at / id） */
const ALLOWED_POST_COLUMNS = new Set<string>([
  'title',
  'slug',
  'channel',
  'excerpt',
  'content_md',
  'content_html',
  'toc',
  'seo_keywords',
  'cover_key',
  'reading_minutes',
  'status',
  'featured',
  'published_at',
  'has_hyperframes',
  'hyperframes_poster',
]);

/** `updateChannel` 允許更新的欄位白名單 */
const ALLOWED_CHANNEL_COLUMNS = new Set<string>([
  'slug',
  'name',
  'icon',
  'description',
  'color',
  'sort_order',
]);
```

- [ ] **Step 2: Filter `updatePost` to use the whitelist**

Replace `updatePost` (lines 635-652) with:

```typescript
export async function updatePost(
  db: D1Database,
  id: number,
  data: Partial<Omit<Post, 'id' | 'created_at' | 'deleted_at' | 'tags'>>
): Promise<void> {
  const fields = Object.entries(data)
    .filter(([k, v]) => v !== undefined && ALLOWED_POST_COLUMNS.has(k))
    .map(([k]) => `${k} = ?`);
  const values = Object.entries(data)
    .filter(([k, v]) => v !== undefined && ALLOWED_POST_COLUMNS.has(k))
    .map(([, v]) => v);

  if (!fields.length) return;

  await db.prepare(`UPDATE posts SET ${fields.join(', ')} WHERE id = ?`)
    .bind(...values, id)
    .run();
}
```

- [ ] **Step 3: Filter `updateChannel` to use the whitelist**

Replace `updateChannel` (lines 701-715) with:

```typescript
export async function updateChannel(
  db: D1Database,
  slug: string,
  data: Partial<Omit<ChannelRow, 'created_at'>>
): Promise<void> {
  const fields = Object.entries(data)
    .filter(([k, v]) => v !== undefined && ALLOWED_CHANNEL_COLUMNS.has(k))
    .map(([k]) => `${k} = ?`);
  const values = Object.entries(data)
    .filter(([k, v]) => v !== undefined && ALLOWED_CHANNEL_COLUMNS.has(k))
    .map(([, v]) => v);
  if (!fields.length) return;
  await db.prepare(`UPDATE channels SET ${fields.join(', ')} WHERE slug = ?`)
    .bind(...values, slug).run();
}
```

- [ ] **Step 4: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/lib/db.ts
git commit -m "fix(db): whitelist updateable columns in updatePost and updateChannel"
```

---

## Task 4: Batch `syncPostTags` to eliminate N+1 queries

**Files:**
- Modify: `src/lib/db.ts` — `syncPostTags` function (lines 658-671)

- [ ] **Step 1: Replace `syncPostTags` with two-phase batch**

Replace the entire `syncPostTags` function (lines 658-671) with:

```typescript
export async function syncPostTags(db: D1Database, postId: number, tagNames: string[]): Promise<void> {
  // 先刪除舊關聯
  await db.prepare(`DELETE FROM post_tags WHERE post_id = ?`).bind(postId).run();

  if (!tagNames.length) return;

  // 正規化：去空白 + 轉 slug
  const normalized = tagNames
    .map((name) => ({ name: name.trim(), slug: name.trim().toLowerCase().replace(/\s+/g, '-') }))
    .filter((t) => t.slug);

  if (!normalized.length) return;

  // Phase 1：批次 upsert 所有 tags
  const tagInserts = normalized.map((t) =>
    db.prepare(`INSERT OR IGNORE INTO tags(name, slug) VALUES (?, ?)`).bind(t.name, t.slug)
  );
  await db.batch(tagInserts);

  // 一次 SELECT 拿回所有 ID（in-clause）
  const slugs = normalized.map((t) => t.slug);
  const placeholders = slugs.map(() => '?').join(',');
  const { results: tagRows } = await db
    .prepare(`SELECT id, slug FROM tags WHERE slug IN (${placeholders})`)
    .bind(...slugs)
    .all<{ id: number; slug: string }>();

  // Phase 2：批次建立 post_tags 關聯
  const relInserts = (tagRows ?? []).map((row) =>
    db.prepare(`INSERT OR IGNORE INTO post_tags(post_id, tag_id) VALUES (?, ?)`).bind(postId, row.id)
  );
  if (relInserts.length) await db.batch(relInserts);
}
```

- [ ] **Step 2: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/lib/db.ts
git commit -m "perf(db): batch syncPostTags to eliminate N+1 queries"
```

---

## Task 5: Replace O(n²) grouping in `getArchive` and `getApprovedComments` with Maps

**Files:**
- Modify: `src/lib/db.ts`

- [ ] **Step 1: Optimize `getArchive` (lines 426-432)**

Replace:

```typescript
  const groups: { ym: string; posts: Post[] }[] = [];
  for (const row of results ?? []) {
    let g = groups.find(x => x.ym === row.ym);
    if (!g) { g = { ym: row.ym, posts: [] }; groups.push(g); }
    g.posts.push(row);
  }
  return groups;
```

with:

```typescript
  // 用 Map 分組（O(n)），原寫法是 Array.find 線性掃描（O(n²)）
  const groupMap = new Map<string, { ym: string; posts: Post[] }>();
  for (const row of results ?? []) {
    let g = groupMap.get(row.ym);
    if (!g) {
      g = { ym: row.ym, posts: [] };
      groupMap.set(row.ym, g);
    }
    g.posts.push(row);
  }
  return Array.from(groupMap.values());
```

- [ ] **Step 2: Optimize `getApprovedComments` nested grouping (lines 475-484)**

Replace:

```typescript
  const comments = results ?? [];

  // 組成巢狀結構
  const topLevel = comments.filter(c => !c.parent_id);
  const replies   = comments.filter(c => c.parent_id);
  for (const top of topLevel) {
    top.replies = replies.filter(r => r.parent_id === top.id);
  }
  return topLevel;
```

with:

```typescript
  const comments = results ?? [];

  // 用 Map 索引 replies，O(n)；原寫法是 topLevel * replies 雙重 filter（O(n²)）
  const repliesByParent = new Map<number, Comment[]>();
  for (const c of comments) {
    if (c.parent_id) {
      const list = repliesByParent.get(c.parent_id);
      if (list) list.push(c);
      else repliesByParent.set(c.parent_id, [c]);
    }
  }

  return comments
    .filter((c) => !c.parent_id)
    .map((top) => ({ ...top, replies: repliesByParent.get(top.id) ?? [] }));
```

- [ ] **Step 3: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/lib/db.ts
git commit -m "perf(db): use Map grouping in getArchive and getApprovedComments"
```

---

## Task 6: Batch UPSERT + UPDATE in `incrementClaps`

**Files:**
- Modify: `src/lib/db.ts` — `incrementClaps` function (lines 518-548)

- [ ] **Step 1: Replace `incrementClaps` with batched UPSERT + UPDATE**

Replace the entire `incrementClaps` function with:

```typescript
export async function incrementClaps(
  db: D1Database,
  postId: number,
  visitorHash: string,
  amount = 1
): Promise<{ total: number; visitor_count: number }> {
  const MAX_PER_VISITOR = 10;

  // 批次：claps 表 upsert + posts.claps 同步更新，合併成一次 batch
  await db.batch([
    db.prepare(`
      INSERT INTO claps(post_id, visitor_hash, count)
      VALUES (?, ?, ?)
      ON CONFLICT(post_id, visitor_hash) DO UPDATE SET
        count = MIN(count + ?, ?),
        updated_at = datetime('now')
    `).bind(postId, visitorHash, Math.min(amount, MAX_PER_VISITOR), amount, MAX_PER_VISITOR),
    db.prepare(`
      UPDATE posts SET claps = (
        SELECT COALESCE(SUM(count), 0) FROM claps WHERE post_id = ?
      ) WHERE id = ?
    `).bind(postId, postId),
  ]);

  const row = await db.prepare(`
    SELECT
      (SELECT COALESCE(SUM(count), 0) FROM claps WHERE post_id = ?) as total,
      (SELECT count FROM claps WHERE post_id = ? AND visitor_hash = ?) as visitor_count
  `).bind(postId, postId, visitorHash).first<{ total: number; visitor_count: number }>();

  return { total: row?.total ?? 0, visitor_count: row?.visitor_count ?? 0 };
}
```

- [ ] **Step 2: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/lib/db.ts
git commit -m "perf(db): batch incrementClaps UPSERT and UPDATE"
```

---

## Task 7: LIKE-escape search in `getAdminPosts`

**Files:**
- Modify: `src/lib/db.ts` — `getAdminPosts` (lines 725-749)

- [ ] **Step 1: Update the imports at top of `db.ts`**

Add this import at the top of the file alongside other imports. Since `validate.ts` is at `src/lib/api/validate.ts` and `db.ts` is at `src/lib/db.ts`, the relative path is `./api/validate`:

```typescript
import { escapeLike } from './api/validate';
```

- [ ] **Step 2: Escape the search term in `getAdminPosts`**

In `getAdminPosts` (lines 733-737), replace:

```typescript
  if (search) {
    conditions.push('(title LIKE ? OR excerpt LIKE ?)');
    const like = `%${search}%`;
    params.push(like, like);
  }
```

with:

```typescript
  if (search) {
    conditions.push(`(title LIKE ? ESCAPE '\\' OR excerpt LIKE ? ESCAPE '\\')`);
    const like = `%${escapeLike(search)}%`;
    params.push(like, like);
  }
```

- [ ] **Step 3: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/lib/db.ts
git commit -m "fix(db): escape LIKE wildcards in admin post search"
```

---

## Task 8: Add `buildPostBody` and `assertSlugAvailable` to `helpers/posts.ts`

**Files:**
- Modify: `src/lib/api/helpers/posts.ts`

- [ ] **Step 1: Update imports**

Replace the existing import line (line 27):

```typescript
import { asString, asBoolInt } from '../validate';
```

with:

```typescript
import { asString, asBoolInt, parseSeoKeywords } from '../validate';
```

Also add at top of file (after the imports):

```typescript
import { errorResponse } from '../errors';
```

- [ ] **Step 2: Add `buildPostBody` and `assertSlugAvailable` at the end of the file**

Append to the bottom of `src/lib/api/helpers/posts.ts`:

```typescript
/** slug 唯一性檢查（給 admin/v1 POST handler 共用）。命中且未軟刪除時拋出 ApiError。 */
export async function assertSlugAvailable(
  env: Bindings,
  slug: string,
  excludeId?: number
): Promise<void> {
  if (!slug) return;
  const row = excludeId
    ? await env.DB.prepare(
        `SELECT id FROM posts WHERE slug = ? AND id != ? AND deleted_at IS NULL`
      ).bind(slug, excludeId).first()
    : await env.DB.prepare(
        `SELECT id FROM posts WHERE slug = ? AND deleted_at IS NULL`
      ).bind(slug).first();
  if (row) {
    throw new ApiError('SLUG_EXISTS', 'slug already exists', 409);
  }
}

/** 從 request body 建構 PostBody（含 seo_keywords / cover_key / featured 標準化） */
export function buildPostBody(
  body: Record<string, unknown>,
  existingCoverKey: string | null
): PostBody {
  const coverKey =
    'cover_key' in body
      ? typeof body.cover_key === 'string'
        ? body.cover_key
        : null
      : existingCoverKey;

  const featuredRaw = body.featured;
  const featured =
    typeof featuredRaw === 'boolean'
      ? featuredRaw
      : typeof featuredRaw === 'number'
        ? featuredRaw
        : undefined;

  return {
    title: asString(body.title).trim(),
    slug: asString(body.slug).trim(),
    channel: asString(body.channel).trim(),
    content_md: asString(body.content_md),
    excerpt: typeof body.excerpt === 'string' ? body.excerpt : undefined,
    cover_key: coverKey,
    featured,
    status: typeof body.status === 'string' ? (body.status as PostBody['status']) : undefined,
    publish_at: typeof body.publish_at === 'string' ? body.publish_at : undefined,
    seo_keywords: parseSeoKeywords(body.seo_keywords),
  };
}
```

Note: `ApiError` is imported from `../errors` (added in step 1).

- [ ] **Step 3: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors. If `ApiError` import path is wrong, adjust to the actual path in your repo (likely `../errors`).

- [ ] **Step 4: Commit**

```bash
git add src/lib/api/helpers/posts.ts
git commit -m "refactor(api): add buildPostBody and assertSlugAvailable helpers"
```

---

## Task 9: Use `parseSeoKeywords` inside `renderAndSavePost` and `autoSyncZhCN`

**Files:**
- Modify: `src/lib/api/helpers/posts.ts`

- [ ] **Step 1: Replace the three `seo_keywords` inline expressions**

In `src/lib/api/helpers/posts.ts`:

**A** — Line 87 (inside `renderAndSavePost`):
Replace:
```typescript
  const seoKeywords = asString(body.seo_keywords).trim().slice(0, 500);
```
with:
```typescript
  const seoKeywords = parseSeoKeywords(body.seo_keywords) ?? '';
```

**B** — Line 154 (inside `autoSyncZhCN` new-post branch):
Replace:
```typescript
      seo_keywords: asString(body.seo_keywords).trim().slice(0, 500),
```
with:
```typescript
      seo_keywords: parseSeoKeywords(body.seo_keywords) ?? '',
```

**C** — Line 169 (inside `autoSyncZhCN` existing-translation branch):
Same replacement as B.

- [ ] **Step 2: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/lib/api/helpers/posts.ts
git commit -m "refactor(api): use parseSeoKeywords in renderAndSavePost"
```

---

## Task 10: Apply fixes to `admin/posts.ts`

**Files:**
- Modify: `src/lib/api/routes/admin/posts.ts`

- [ ] **Step 1: Update imports**

Replace the import block (lines 9-15):

```typescript
import { Hono } from 'hono';
import { requireAdmin } from '../../middlewares/auth';
import { errorResponse } from '../../errors';
import { parseId, requireFields, pick, asString, asBoolInt } from '../../validate';
import { renderAndSavePost, type PostBody } from '../../helpers/posts';
import { getAdminPosts, softDeletePost, syncPostTags, getPostById, ensureFeaturedOrder, reorderFeaturedPost, type PostStatus } from '@lib/db';
import type { Bindings } from '../../context';
```

with:

```typescript
import { Hono } from 'hono';
import { requireAdmin } from '../../middlewares/auth';
import { errorResponse } from '../../errors';
import { parseId, requireFields } from '../../validate';
import { renderAndSavePost, buildPostBody, assertSlugAvailable, type PostBody } from '../../helpers/posts';
import { getAdminPosts, softDeletePost, syncPostTags, getPostById, ensureFeaturedOrder, reorderFeaturedPost, type PostStatus } from '@lib/db';
import type { Bindings } from '../../context';
```

- [ ] **Step 2: Add slug uniqueness check to POST handler**

Inside `r.post('/')` (starts at line 44), insert this block AFTER the `requireFields` check (after line 51) and BEFORE the `renderAndSavePost` call (line 57):

```typescript
  // slug 唯一性
  try {
    await assertSlugAvailable(c.env, typeof body.slug === 'string' ? body.slug : '');
  } catch (e) {
    if (e instanceof Error && 'code' in e && (e as { code: string }).code === 'SLUG_EXISTS') {
      return errorResponse(c, 'SLUG_EXISTS', 'slug already exists', 409);
    }
    throw e;
  }
```

- [ ] **Step 3: Validate `status` query param in GET**

In `r.get('/')` (starts line 23), replace the status extraction:

```typescript
  const status = c.req.query('status') as PostStatus | undefined;
```

with:

```typescript
  const statusParam = c.req.query('status');
  if (statusParam !== undefined && !VALID_POST_STATUSES.has(statusParam as PostStatus)) {
    return errorResponse(c, 'INVALID_STATUS', 'invalid status', 400);
  }
  const status = statusParam as PostStatus | undefined;
```

- [ ] **Step 4: Remove dead `if (old)` and add error logging in PUT**

In `r.put('/:id')` (starts line 69), replace lines 82-86:

```typescript
  if (old) {
    await c.env.DB.prepare(
      `INSERT INTO post_revisions(post_id, title, content_md) VALUES (?, ?, ?)`
    ).bind(id, old.title, old.content_md).run().catch(() => {});
  }
```

with:

```typescript
  // 寫入版本歷史（保留舊 title/content_md）
  await c.env.DB.prepare(
    `INSERT INTO post_revisions(post_id, title, content_md) VALUES (?, ?, ?)`
  ).bind(id, old.title, old.content_md).run().catch((e) =>
    console.error('[api] post revision insert failed:', e)
  );
```

- [ ] **Step 5: Replace inline `PostBody` construction in PUT with `buildPostBody`**

In `r.put('/:id')`, replace lines 88-113 (the entire body validation + PostBody construction block):

```typescript
  // 欄位白名單 + 型別校驗
  const bodyTyped = body as Record<string, unknown>;
  if (typeof bodyTyped.status === 'string' && !VALID_POST_STATUSES.has(bodyTyped.status as PostStatus)) {
    return errorResponse(c, 'INVALID_STATUS', 'invalid status', 400);
  }

  const seoKeywords = typeof bodyTyped.seo_keywords === 'string'
    ? (bodyTyped.seo_keywords as string).trim().slice(0, 500)
    : '';

  const coverKey = 'cover_key' in bodyTyped
    ? (typeof bodyTyped.cover_key === 'string' ? bodyTyped.cover_key : null)
    : old.cover_key;

  const postBody: PostBody = {
    title: asString(bodyTyped.title),
    slug: asString(bodyTyped.slug),
    channel: asString(bodyTyped.channel),
    content_md: asString(bodyTyped.content_md),
    excerpt: typeof bodyTyped.excerpt === 'string' ? bodyTyped.excerpt : undefined,
    cover_key: coverKey,
    featured: typeof bodyTyped.featured === 'boolean' ? bodyTyped.featured : (typeof bodyTyped.featured === 'number' ? bodyTyped.featured : undefined),
    status: typeof bodyTyped.status === 'string' ? bodyTyped.status as PostStatus : 'draft',
    publish_at: typeof bodyTyped.publish_at === 'string' ? bodyTyped.publish_at : undefined,
    seo_keywords: seoKeywords,
  };
```

with:

```typescript
  // 欄位白名單 + 型別校驗
  const bodyTyped = body as Record<string, unknown>;
  if (typeof bodyTyped.status === 'string' && !VALID_POST_STATUSES.has(bodyTyped.status as PostStatus)) {
    return errorResponse(c, 'INVALID_STATUS', 'invalid status', 400);
  }

  const postBody = buildPostBody(bodyTyped, old.cover_key);
```

- [ ] **Step 6: Update `syncPostTags` filter call**

Replace (line 122-124):

```typescript
  if (Array.isArray(bodyTyped.tags)) {
    await syncPostTags(c.env.DB, id, bodyTyped.tags.filter((t: unknown) => typeof t === 'string'));
  }
```

with:

```typescript
  if (Array.isArray(bodyTyped.tags)) {
    await syncPostTags(c.env.DB, id, bodyTyped.tags.filter((t): t is string => typeof t === 'string'));
  }
```

(This is the same as before but with a type predicate — no behavior change, just better typing for the call site after the previous changes.)

- [ ] **Step 7: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 8: Commit**

```bash
git add src/lib/api/routes/admin/posts.ts
git commit -m "refactor(admin/posts): slug check, buildPostBody, error logging, status validation"
```

---

## Task 11: Add existence checks to `admin/comments.ts`

**Files:**
- Modify: `src/lib/api/routes/admin/comments.ts`

- [ ] **Step 1: Update PUT to check existence**

Replace `r.put('/:id')` (lines 38-48):

```typescript
r.put('/:id', async (c) => {
  const id = parseId(c.req.param('id'));
  if (!id) return errorResponse(c, 'INVALID_ID', 'invalid id', 400);
  const { status } = await c.req.json() as { status: string };
  if (!['approved', 'spam', 'pending'].includes(status)) {
    return errorResponse(c, 'INVALID_STATUS', 'invalid status', 400);
  }
  await c.env.DB.prepare(`UPDATE comments SET status = ? WHERE id = ?`)
    .bind(status, id).run();
  return c.json({ ok: true });
});
```

with:

```typescript
r.put('/:id', async (c) => {
  const id = parseId(c.req.param('id'));
  if (!id) return errorResponse(c, 'INVALID_ID', 'invalid id', 400);
  const { status } = await c.req.json() as { status: string };
  if (!['approved', 'spam', 'pending'].includes(status)) {
    return errorResponse(c, 'INVALID_STATUS', 'invalid status', 400);
  }
  const existing = await c.env.DB.prepare(`SELECT id FROM comments WHERE id = ?`)
    .bind(id).first();
  if (!existing) return errorResponse(c, 'NOT_FOUND', 'comment not found', 404);
  await c.env.DB.prepare(`UPDATE comments SET status = ? WHERE id = ?`)
    .bind(status, id).run();
  return c.json({ ok: true });
});
```

- [ ] **Step 2: Update DELETE to check existence**

Replace `r.delete('/:id')` (lines 50-55):

```typescript
r.delete('/:id', async (c) => {
  const id = parseId(c.req.param('id'));
  if (!id) return errorResponse(c, 'INVALID_ID', 'invalid id', 400);
  await c.env.DB.prepare(`DELETE FROM comments WHERE id = ?`).bind(id).run();
  return c.json({ ok: true });
});
```

with:

```typescript
r.delete('/:id', async (c) => {
  const id = parseId(c.req.param('id'));
  if (!id) return errorResponse(c, 'INVALID_ID', 'invalid id', 400);
  const existing = await c.env.DB.prepare(`SELECT id FROM comments WHERE id = ?`)
    .bind(id).first();
  if (!existing) return errorResponse(c, 'NOT_FOUND', 'comment not found', 404);
  await c.env.DB.prepare(`DELETE FROM comments WHERE id = ?`).bind(id).run();
  return c.json({ ok: true });
});
```

- [ ] **Step 3: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/lib/api/routes/admin/comments.ts
git commit -m "fix(admin/comments): add existence checks before update and delete"
```

---

## Task 12: Update `admin/posts-translations.ts` to use `parseSeoKeywords`

**Files:**
- Modify: `src/lib/api/routes/admin/posts-translations.ts`

- [ ] **Step 1: Add `parseSeoKeywords` to imports**

Find the existing import line for `validate` (likely `import { parseId } from '../../validate';` or similar). Add `parseSeoKeywords` to the import list:

```typescript
import { parseId, parseSeoKeywords } from '../../validate';
```

(Adjust if the existing import is a single function — add to the existing line.)

- [ ] **Step 2: Replace the inline `seo_keywords` expression**

Find the line that currently has:

```typescript
seo_keywords: typeof body.seo_keywords === 'string' ? (body.seo_keywords as string).trim().slice(0, 500) : '',
```

(or similar wording with `.trim().slice(0, 500)`). Replace with:

```typescript
seo_keywords: parseSeoKeywords(body.seo_keywords) ?? '',
```

There may be one or two occurrences in this file — replace all of them.

- [ ] **Step 3: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/lib/api/routes/admin/posts-translations.ts
git commit -m "refactor(admin/posts-translations): use parseSeoKeywords"
```

---

## Task 13: Add `parent_id` existence check to `public/comments.ts`

**Files:**
- Modify: `src/lib/api/routes/public/comments.ts`

- [ ] **Step 1: Add the parent_id validation after the existing content checks**

Inside `r.post('/')` (after the `content` validation block, around line 38), add:

```typescript
  if (parent_id !== undefined && parent_id !== null) {
    if (typeof parent_id !== 'number') {
      return errorResponse(c, 'INVALID_PARENT_ID', 'invalid parent_id', 400);
    }
    const parent = await c.env.DB.prepare(
      `SELECT id, post_id FROM comments WHERE id = ?`
    ).bind(parent_id).first<{ id: number; post_id: number }>();
    if (!parent || parent.post_id !== post_id) {
      return errorResponse(c, 'INVALID_PARENT_ID', 'parent comment not found or belongs to different post', 400);
    }
  }
```

- [ ] **Step 2: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add src/lib/api/routes/public/comments.ts
git commit -m "fix(public/comments): validate parent_id exists and matches post_id"
```

---

## Task 14: Update `v1/posts.ts` to use `buildPostBody`, `parseSeoKeywords`, `pick`, and `assertSlugAvailable`

**Files:**
- Modify: `src/lib/api/routes/v1/posts.ts`

- [ ] **Step 1: Update imports**

Replace lines 17-20:

```typescript
import { parseId, requireFields, asString, asBoolInt } from '../../validate';
import { v1RateLimit } from '../../middlewares/ratelimit';
import { renderAndSavePost, type PostBody } from '../../helpers/posts';
import { getAdminPosts, getPostById, syncPostTags, type PostStatus } from '@lib/db';
```

with:

```typescript
import { parseId, requireFields, pick } from '../../validate';
import { v1RateLimit } from '../../middlewares/ratelimit';
import { renderAndSavePost, buildPostBody, assertSlugAvailable, type PostBody } from '../../helpers/posts';
import { getAdminPosts, getPostById, syncPostTags, type PostStatus } from '@lib/db';
```

- [ ] **Step 2: Replace slug check + PostBody construction in POST**

Replace lines 61-76:

```typescript
  // slug 唯一性
  const existing = await c.env.DB.prepare(
    `SELECT id FROM posts WHERE slug = ? AND deleted_at IS NULL`
  ).bind(asString(body.slug)).first();
  if (existing) return errorResponse(c, 'SLUG_EXISTS', 'slug already exists', 409);

  const postBody: PostBody = {
    title: asString(body.title),
    slug: asString(body.slug),
    channel: asString(body.channel),
    content_md: asString(body.content_md),
    excerpt: typeof body.excerpt === 'string' ? body.excerpt : undefined,
    cover_key: typeof body.cover_key === 'string' ? body.cover_key : null,
    featured: typeof body.featured === 'boolean' ? body.featured : undefined,
    seo_keywords: typeof body.seo_keywords === 'string' ? (body.seo_keywords as string).trim().slice(0, 500) : undefined,
  };

  const { id } = await renderAndSavePost(c.env, postBody, undefined, {
    defaultStatus: 'draft',  // 強制 draft
  });
```

with:

```typescript
  // slug 唯一性
  try {
    await assertSlugAvailable(c.env, typeof body.slug === 'string' ? body.slug : '');
  } catch (e) {
    if (e instanceof Error && 'code' in e && (e as { code: string }).code === 'SLUG_EXISTS') {
      return errorResponse(c, 'SLUG_EXISTS', 'slug already exists', 409);
    }
    throw e;
  }

  const postBody = buildPostBody(body as Record<string, unknown>, null);

  const { id } = await renderAndSavePost(c.env, postBody, undefined, {
    defaultStatus: 'draft',  // 強制 draft
  });
```

- [ ] **Step 3: Update tags filter type predicate in POST**

Replace (line 82-84):

```typescript
  if (Array.isArray(body.tags)) {
    await syncPostTags(c.env.DB, id, body.tags.filter((t: unknown) => typeof t === 'string'));
  }
```

with:

```typescript
  if (Array.isArray(body.tags)) {
    await syncPostTags(c.env.DB, id, body.tags.filter((t): t is string => typeof t === 'string'));
  }
```

- [ ] **Step 4: Replace manual `pick` loop + PostBody construction in PUT**

Replace lines 106-133:

```typescript
  // 欄位白名單
  const ALLOWED_KEYS = ['title', 'slug', 'channel', 'content_md', 'excerpt', 'seo_keywords', 'cover_key', 'featured'] as const;
  const bodyTyped: Record<string, unknown> = {};
  for (const k of ALLOWED_KEYS) {
    if (k in body) bodyTyped[k] = body[k];
  }

  if (typeof bodyTyped.slug === 'string' && bodyTyped.slug) {
    const conflict = await c.env.DB.prepare(
      `SELECT id FROM posts WHERE slug = ? AND id != ? AND deleted_at IS NULL`
    ).bind(bodyTyped.slug, id).first();
    if (conflict) return errorResponse(c, 'SLUG_EXISTS', 'slug already exists', 409);
  }

  const coverKey = 'cover_key' in bodyTyped
    ? (typeof bodyTyped.cover_key === 'string' ? bodyTyped.cover_key : null)
    : current.cover_key;

  const postBody: PostBody = {
    title: asString(bodyTyped.title),
    slug: asString(bodyTyped.slug),
    channel: asString(bodyTyped.channel),
    content_md: asString(bodyTyped.content_md),
    excerpt: typeof bodyTyped.excerpt === 'string' ? bodyTyped.excerpt : undefined,
    cover_key: coverKey,
    featured: typeof bodyTyped.featured === 'boolean' ? bodyTyped.featured : undefined,
    seo_keywords: typeof bodyTyped.seo_keywords === 'string' ? (bodyTyped.seo_keywords as string).trim().slice(0, 500) : undefined,
  };
```

with:

```typescript
  // 欄位白名單
  const ALLOWED_KEYS = ['title', 'slug', 'channel', 'content_md', 'excerpt', 'seo_keywords', 'cover_key', 'featured'] as const;
  const bodyTyped = pick(body as Record<string, unknown>, ALLOWED_KEYS);

  if (typeof bodyTyped.slug === 'string' && bodyTyped.slug) {
    try {
      await assertSlugAvailable(c.env, bodyTyped.slug, id);
    } catch (e) {
      if (e instanceof Error && 'code' in e && (e as { code: string }).code === 'SLUG_EXISTS') {
        return errorResponse(c, 'SLUG_EXISTS', 'slug already exists', 409);
      }
      throw e;
    }
  }

  const postBody = buildPostBody(bodyTyped as Record<string, unknown>, current.cover_key);
```

- [ ] **Step 5: Update tags filter type predicate in PUT**

Replace (line 137-139):

```typescript
  if (Array.isArray(body.tags)) {
    await syncPostTags(c.env.DB, id, body.tags.filter((t: unknown) => typeof t === 'string'));
  }
```

with:

```typescript
  if (Array.isArray(body.tags)) {
    await syncPostTags(c.env.DB, id, body.tags.filter((t): t is string => typeof t === 'string'));
  }
```

- [ ] **Step 6: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors. If `pick` complains about generic types, cast: `pick(body as Record<string, unknown>, [...ALLOWED_KEYS])`.

- [ ] **Step 7: Commit**

```bash
git add src/lib/api/routes/v1/posts.ts
git commit -m "refactor(v1/posts): buildPostBody, pick, parseSeoKeywords, assertSlugAvailable"
```

---

## Task 15: Update `v1/posts-translations.ts` to use `parseSeoKeywords`

**Files:**
- Modify: `src/lib/api/routes/v1/posts-translations.ts`

- [ ] **Step 1: Update validate import**

Find the existing import from `'../../validate'` (likely just `parseId`). Add `parseSeoKeywords`:

```typescript
import { parseId, parseSeoKeywords } from '../../validate';
```

- [ ] **Step 2: Replace inline seo_keywords expression**

Find the line with `.trim().slice(0, 500)` for `seo_keywords`. Replace with:

```typescript
seo_keywords: parseSeoKeywords(body.seo_keywords) ?? '',
```

(Replace all occurrences if there are multiple.)

- [ ] **Step 3: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/lib/api/routes/v1/posts-translations.ts
git commit -m "refactor(v1/posts-translations): use parseSeoKeywords"
```

---

## Task 16: Final build + smoke check

- [ ] **Step 1: Run full TypeScript type check**

Run: `npx tsc --noEmit`
Expected: zero errors. If any error appears, fix it before continuing.

- [ ] **Step 2: Run Astro build**

Run: `npm run build`
Expected: build completes successfully. If errors appear (especially around `validate.ts` exports, the `parseId` import, or `assertSlugAvailable` `ApiError` import), trace back to the relevant task and fix.

- [ ] **Step 3: Commit (if any fixups were needed)**

If the previous tasks are clean, skip this step. If you made adjustments during steps 1-2, commit them:

```bash
git add -A
git commit -m "chore: build verification fixes"
```

- [ ] **Step 4: Final summary commit**

Verify all changes are committed:

Run: `git status`
Expected: clean working tree.

Then run: `git log --oneline -20`
Expected: list shows all 15 task commits plus the original design/spec commits.

---

## Acceptance Criteria (Mapping Back to Spec)

| Spec Section | Implemented In |
|---|---|
| 1.1 Column whitelists | Task 3 |
| 1.2 No error leak | Task 2 |
| 1.3 LIKE escape admin | Task 7 |
| 1.4 Slug check admin POST | Task 10 (step 2) |
| 2.1 Batch syncPostTags | Task 4 |
| 2.2 Map grouping | Task 5 |
| 2.3 Batch incrementClaps | Task 6 |
| 3.1 parseSeoKeywords | Task 1 (helper) + Tasks 8, 9, 10, 12, 14, 15 (usages) |
| 3.2 buildPostBody | Task 8 (helper) + Tasks 10, 14 (usages) |
| 3.3 pick() in v1 | Task 14 |
| 4.1 parent_id check | Task 13 |
| 4.2 comment existence | Task 11 |
| 4.3 status validation | Task 10 (step 3) |
| 4.4 revision error logging | Task 10 (step 4) |

All 14 fixes from the design spec are covered.