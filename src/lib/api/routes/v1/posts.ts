/**
 * v1 — 外部文章 API（Bearer API Key）
 * - GET    /api/v1/posts
 * - GET    /api/v1/posts/:id
 * - POST   /api/v1/posts
 * - PUT    /api/v1/posts/:id
 * - PUT    /api/v1/posts/:id/translations/:lang
 *
 * 安全守衛：
 * - POST 一律建立為 draft（外部金鑰不可直接發布）
 * - PUT 只允許修改 status='draft' 的文章（保護已發布內容）
 * - PUT 欄位白名單（不可改 status / views / claps）
 */
import { Hono } from 'hono';
import { requireApiKey } from '../../middlewares/auth';
import { errorResponse } from '../../errors';
import { parseId, requireFields, pick } from '../../validate';
import { v1RateLimit } from '../../middlewares/ratelimit';
import { renderAndSavePost, buildPostBody, assertSlugAvailable } from '../../helpers/posts';
import { getAdminPosts, getPostById, syncPostTags, type PostStatus } from '@lib/db';
import type { Bindings } from '../../context';

const r = new Hono<{ Bindings: Bindings }>();
r.use('*', requireApiKey());

r.get('/', async (c) => {
  if (!(await v1RateLimit(c))) return errorResponse(c, 'RATE_LIMITED', 'rate_limited', 429);
  const status = c.req.query('status') as PostStatus | undefined;
  const page = Math.max(1, Number(c.req.query('page') ?? 1));
  const search = c.req.query('search') ?? undefined;
  const limit = 20;

  const { posts, total } = await getAdminPosts(c.env.DB, {
    status,
    limit,
    offset: (page - 1) * limit,
    search,
  });
  return c.json({ posts, total, page, totalPages: Math.ceil(total / limit) });
});

r.get('/:id', async (c) => {
  if (!(await v1RateLimit(c))) return errorResponse(c, 'RATE_LIMITED', 'rate_limited', 429);
  const id = parseId(c.req.param('id'));
  if (!id) return errorResponse(c, 'INVALID_ID', 'invalid id', 400);
  const post = await getPostById(c.env.DB, id);
  if (!post) return errorResponse(c, 'NOT_FOUND', 'not found', 404);
  return c.json(post);
});

r.post('/', async (c) => {
  if (!(await v1RateLimit(c))) return errorResponse(c, 'RATE_LIMITED', 'rate_limited', 429);
  const body = await c.req.json().catch(() => null);
  if (!body) return errorResponse(c, 'INVALID_JSON', 'invalid json', 400);

  const missing = requireFields(body, ['title', 'slug', 'channel', 'content_md']);
  if (missing.length) {
    return errorResponse(c, 'MISSING_FIELDS', 'title, slug, channel, content_md are required', 400);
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
  postBody.status = 'draft'; // 外部 API 永遠只能建立草稿

  const { id } = await renderAndSavePost(c.env, postBody, undefined, {
    defaultStatus: 'draft',  // 強制 draft
  });

  if (Array.isArray(body.tags)) {
    await syncPostTags(c.env.DB, id, (body.tags as unknown[]).filter((t): t is string => typeof t === 'string'));
  }

  return c.json({ id, status: 'draft' }, 201);
});

r.put('/:id', async (c) => {
  if (!(await v1RateLimit(c))) return errorResponse(c, 'RATE_LIMITED', 'rate_limited', 429);
  const id = parseId(c.req.param('id'));
  if (!id) return errorResponse(c, 'INVALID_ID', 'invalid id', 400);

  // 只允許修改 draft
  const current = await c.env.DB.prepare(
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
    status: string;
  }>();
  if (!current) return errorResponse(c, 'NOT_FOUND', 'not found', 404);
  if (current.status !== 'draft') {
    return errorResponse(c, 'NOT_DRAFT', 'only draft posts can be modified via this API', 403);
  }

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) return errorResponse(c, 'INVALID_JSON', 'invalid json', 400);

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

  const postBody = buildPostBody({ ...current, ...bodyTyped }, current.cover_key);
  postBody.status = 'draft';

  await renderAndSavePost(c.env, postBody, id, { defaultStatus: 'draft' });

  if (Array.isArray(body.tags)) {
    await syncPostTags(c.env.DB, id, (body.tags as unknown[]).filter((t): t is string => typeof t === 'string'));
  }

  return c.json({ ok: true });
});

export default r;
