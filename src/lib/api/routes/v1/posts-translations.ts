/**
 * v1 — 翻譯管理（Bearer API Key）
 * - PUT /api/v1/posts/:id/translations/:lang
 *
 * 安全守衛：只允許修改 draft 文章的翻譯。
 */
import { Hono } from 'hono';
import { requireApiKey } from '../../middlewares/auth';
import { errorResponse } from '../../errors';
import { parseId, parseSeoKeywords } from '../../validate';
import { v1RateLimit } from '../../middlewares/ratelimit';
import { renderMarkdown } from '@lib/markdown';
import { upsertPostTranslation, type TranslationLang } from '@lib/db';
import type { Bindings } from '../../context';

const r = new Hono<{ Bindings: Bindings }>();
r.use('*', requireApiKey());

r.put('/:id/translations/:lang', async (c) => {
  if (!(await v1RateLimit(c))) return errorResponse(c, 'RATE_LIMITED', 'rate_limited', 429);

  const id = parseId(c.req.param('id'));
  const lang = c.req.param('lang') as TranslationLang;
  if (!id || (lang !== 'zh-CN' && lang !== 'en')) {
    return errorResponse(c, 'INVALID_PARAMS', 'invalid id or lang', 400);
  }

  const current = await c.env.DB.prepare(
    `SELECT status FROM posts WHERE id = ? AND deleted_at IS NULL`
  ).bind(id).first<{ status: string }>();
  if (!current) return errorResponse(c, 'NOT_FOUND', 'not found', 404);
  if (current.status !== 'draft') {
    return errorResponse(c, 'NOT_DRAFT', 'only draft posts can be modified via this API', 403);
  }

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) return errorResponse(c, 'INVALID_JSON', 'invalid json', 400);

  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const excerpt = typeof body.excerpt === 'string' ? body.excerpt.trim() : '';
  const contentMd = typeof body.content_md === 'string' ? body.content_md : '';
  const seoKeywords = parseSeoKeywords(body.seo_keywords) ?? '';

  if (!title || !contentMd) {
    return errorResponse(c, 'MISSING_FIELDS', 'title and content_md are required', 400);
  }

  const { html, toc } = await renderMarkdown(contentMd);

  await upsertPostTranslation(c.env.DB, id, lang, {
    title,
    excerpt,
    content_md: contentMd,
    content_html: html,
    toc: JSON.stringify(toc),
    seo_keywords: seoKeywords,
    auto_converted: false,
  });

  return c.json({ ok: true });
});

export default r;
