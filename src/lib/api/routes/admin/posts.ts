/**
 * 後台 — 文章 CRUD
 * - GET    /api/admin/posts
 * - POST   /api/admin/posts
 * - PUT    /api/admin/posts/:id
 * - DELETE /api/admin/posts/:id
 * - POST   /api/admin/posts/bulk
 * - POST   /api/admin/posts/bulk-redistribute
 */
import { Hono } from 'hono';
import { requireAdmin } from '../../middlewares/auth';
import { errorResponse } from '../../errors';
import { parseId, requireFields } from '../../validate';
import { renderAndSavePost, buildPostBody, assertSlugAvailable } from '../../helpers/posts';
import { getAdminPosts, softDeletePost, syncPostTags, ensureFeaturedOrder, reorderFeaturedPost, type PostStatus, ADMIN_POST_SORTS, type AdminPostSort, type SortDir } from '@lib/db';
import { redistributePost } from '@lib/socialDistribute';
import type { Bindings } from '../../context';

const r = new Hono<{ Bindings: Bindings }>();
r.use('*', requireAdmin());

const VALID_POST_STATUSES = new Set<PostStatus>(['draft', 'published', 'archived', 'scheduled']);

// 列表
r.get('/', async (c) => {
  const statusParam = c.req.query('status');
  if (statusParam !== undefined && !VALID_POST_STATUSES.has(statusParam as PostStatus)) {
    return errorResponse(c, 'INVALID_STATUS', 'invalid status', 400);
  }
  const status = statusParam as PostStatus | undefined;
  const page = Math.max(1, Number(c.req.query('page') ?? 1));
  const search = c.req.query('search') ?? undefined;
  const channel = c.req.query('channel') ?? undefined;
  const featuredParam = c.req.query('featured');
  const featured = featuredParam === '1' ? true : featuredParam === '0' ? false : undefined;
  const sortParam = c.req.query('sort');
  const sort: AdminPostSort = sortParam && (ADMIN_POST_SORTS as readonly string[]).includes(sortParam)
    ? (sortParam as AdminPostSort)
    : 'created_at';
  const dir: SortDir = c.req.query('dir') === 'asc' ? 'asc' : 'desc';
  const limit = 20;

  const { posts, total } = await getAdminPosts(c.env.DB, {
    status,
    channel,
    limit,
    offset: (page - 1) * limit,
    search,
    featured,
    sort,
    dir,
  });
  return c.json({ posts, total, page, totalPages: Math.ceil(total / limit) });
});

// 新建
r.post('/', async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body) return errorResponse(c, 'INVALID_JSON', 'invalid json', 400);

  const missing = requireFields(body, ['title', 'slug', 'channel', 'content_md']);
  if (missing.length) {
    return errorResponse(c, 'MISSING_FIELDS', `缺少欄位：${missing.join(', ')}`, 400);
  }

  if (typeof body.status === 'string' && !VALID_POST_STATUSES.has(body.status as PostStatus)) {
    return errorResponse(c, 'INVALID_STATUS', 'invalid status', 400);
  }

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
  const { id, status, publishedAt } = await renderAndSavePost(c.env, postBody, undefined);

  if (Array.isArray(body.tags)) {
    await syncPostTags(c.env.DB, id, body.tags.filter((t: unknown) => typeof t === 'string'));
  }

  await ensureFeaturedOrder(c.env.DB, id);

  return c.json({ id, status, published_at: publishedAt }, 201);
});

// 更新
r.put('/:id', async (c) => {
  const id = parseId(c.req.param('id'));
  if (!id) return errorResponse(c, 'INVALID_ID', 'invalid id', 400);

  const body = await c.req.json().catch(() => null);
  if (!body) return errorResponse(c, 'INVALID_REQUEST', 'invalid request', 400);

  // 取出舊 title/content_md 寫進版本歷史
  const old = await c.env.DB.prepare(
    `SELECT title, slug, channel, content_md, excerpt, seo_keywords, cover_key, featured, status
     FROM posts WHERE id = ? AND deleted_at IS NULL`
  ).bind(id).first<{
    title: string;
    slug: string;
    channel: string;
    content_md: string;
    excerpt: string | null;
    seo_keywords: string | null;
    cover_key: string | null;
    featured: number;
    status: PostStatus;
  }>();
  if (!old) return errorResponse(c, 'NOT_FOUND', 'not found', 404);

  // 寫入版本歷史（保留舊 title/content_md）
  await c.env.DB.prepare(
    `INSERT INTO post_revisions(post_id, title, content_md) VALUES (?, ?, ?)`
  ).bind(id, old.title, old.content_md).run().catch((e) =>
    console.error('[api] post revision insert failed:', e)
  );

  // 欄位白名單 + 型別校驗
  const bodyTyped = body as Record<string, unknown>;
  if (typeof bodyTyped.status === 'string' && !VALID_POST_STATUSES.has(bodyTyped.status as PostStatus)) {
    return errorResponse(c, 'INVALID_STATUS', 'invalid status', 400);
  }

  const postBody = buildPostBody({ ...old, ...bodyTyped }, old.cover_key);

  const { status, publishedAt } = await renderAndSavePost(
    c.env,
    postBody,
    id,
    { publishAtOverride: typeof bodyTyped.publish_at === 'string' ? bodyTyped.publish_at : undefined }
  );

  if (Array.isArray(bodyTyped.tags)) {
    await syncPostTags(c.env.DB, id, bodyTyped.tags.filter((t: unknown) => typeof t === 'string'));
  }

  await ensureFeaturedOrder(c.env.DB, id);

  return c.json({ ok: true, status, published_at: publishedAt });
});

// 手動重新分發到社群（後台按鈕）— 強制再送一次 Make webhook
r.post('/:id/redistribute', async (c) => {
  const id = parseId(c.req.param('id'));
  if (!id) return errorResponse(c, 'INVALID_ID', 'invalid id', 400);
  const result = await redistributePost(c.env.DB, c.env, id);
  if (result === 'not_found') return errorResponse(c, 'NOT_FOUND', 'not found', 404);
  if (result === 'not_published') return errorResponse(c, 'NOT_PUBLISHED', '只有已發佈文章可分發', 400);
  if (result === 'no_webhook') return errorResponse(c, 'NO_WEBHOOK', '尚未設定 MAKE_WEBHOOK_URL', 400);
  if (result === 'webhook_failed') return errorResponse(c, 'WEBHOOK_FAILED', 'Make webhook 回應失敗，請稍後再試', 502);
  return c.json({ ok: true });
});

// 刪除（軟刪除）
r.delete('/:id', async (c) => {
  const id = parseId(c.req.param('id'));
  if (!id) return errorResponse(c, 'INVALID_ID', 'invalid id', 400);
  await softDeletePost(c.env.DB, id);
  return c.json({ ok: true });
});

// 精選文章排序（上/下移動）
r.post('/reorder', async (c) => {
  const body = await c.req.json().catch(() => null) as { id?: number; direction?: string } | null;
  if (!body || typeof body.id !== 'number') {
    return errorResponse(c, 'INVALID_REQUEST', 'id required', 400);
  }
  if (body.direction !== 'up' && body.direction !== 'down') {
    return errorResponse(c, 'INVALID_DIRECTION', 'direction must be up or down', 400);
  }
  const swapped = await reorderFeaturedPost(c.env.DB, body.id, body.direction);
  return c.json({ ok: true, swapped });
});

// 批次操作
r.post('/bulk', async (c) => {
  const { ids, action } = await c.req.json().catch(() => ({})) as {
    ids?: number[]; action?: string;
  };
  if (!Array.isArray(ids) || !ids.length) {
    return errorResponse(c, 'IDS_REQUIRED', 'ids required', 400);
  }
  if (ids.length > 200) {
    return errorResponse(c, 'TOO_MANY_IDS', 'too many ids', 400);
  }
  const placeholders = ids.map(() => '?').join(',');

  if (action === 'publish') {
    await c.env.DB.prepare(
      `UPDATE posts SET status='published', published_at=COALESCE(published_at, datetime('now')) WHERE id IN(${placeholders}) AND deleted_at IS NULL`
    ).bind(...ids).run();
  } else if (action === 'draft') {
    await c.env.DB.prepare(
      `UPDATE posts SET status='draft' WHERE id IN(${placeholders}) AND deleted_at IS NULL`
    ).bind(...ids).run();
  } else if (action === 'delete') {
    await c.env.DB.prepare(
      `UPDATE posts SET deleted_at=datetime('now') WHERE id IN(${placeholders})`
    ).bind(...ids).run();
  } else {
    return errorResponse(c, 'UNKNOWN_ACTION', 'unknown action', 400);
  }
  return c.json({ ok: true, affected: ids.length });
});

// 批次重新分發到社群（每篇獨立打一次 Make webhook，回傳逐篇結果）
// 限制：單次最多 50 篇（避免 webhook 阻塞太久）
r.post('/bulk-redistribute', async (c) => {
  const { ids } = await c.req.json().catch(() => ({})) as { ids?: number[] };
  if (!Array.isArray(ids) || !ids.length) {
    return errorResponse(c, 'IDS_REQUIRED', 'ids required', 400);
  }
  if (ids.length > 50) {
    return errorResponse(c, 'TOO_MANY_IDS', '單次最多 50 篇', 400);
  }
  // 數字去重 + 過濾
  const uniqIds = Array.from(new Set(ids.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))));
  if (!uniqIds.length) {
    return errorResponse(c, 'IDS_REQUIRED', 'ids required', 400);
  }

  const results: Array<{ id: number; ok: boolean; reason?: string }> = [];
  for (const id of uniqIds) {
    const result = await redistributePost(c.env.DB, c.env, id);
    results.push({
      id,
      ok: result === true,
      reason: result === true ? undefined : result,
    });
  }
  const success = results.filter(r => r.ok).length;
  return c.json({ ok: true, total: uniqIds.length, success, results });
});

export default r;
