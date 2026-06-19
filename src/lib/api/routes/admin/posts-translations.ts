/**
 * 後台 — 文章翻譯管理
 * - GET    /api/admin/posts/:id/translations
 * - POST   /api/admin/posts/:id/translations/auto
 * - PUT    /api/admin/posts/:id/translations/:lang
 * - DELETE /api/admin/posts/:id/translations/:lang
 */
import { Hono } from 'hono';
import { requireAdmin } from '../../middlewares/auth';
import { errorResponse } from '../../errors';
import { parseId, parseSeoKeywords } from '../../validate';
import { renderMarkdown } from '@lib/markdown';
import { t2s } from '@lib/t2s';
import {
  getPostTranslations, getPostTranslation, upsertPostTranslation, deletePostTranslation,
  type TranslationLang,
} from '@lib/db';
import type { Bindings } from '../../context';

const r = new Hono<{ Bindings: Bindings }>();
r.use('*', requireAdmin());

r.get('/:id/translations', async (c) => {
  const id = parseId(c.req.param('id'));
  if (!id) return errorResponse(c, 'INVALID_ID', 'invalid id', 400);
  const translations = await getPostTranslations(c.env.DB, id);
  return c.json({ translations });
});

r.post('/:id/translations/auto', async (c) => {
  const id = parseId(c.req.param('id'));
  if (!id) return errorResponse(c, 'INVALID_ID', 'invalid id', 400);

  const body = await c.req.json().catch(() => ({})) as { lang?: TranslationLang };
  const lang = body.lang ?? 'zh-CN';
  if (lang !== 'zh-CN') {
    return errorResponse(c, 'UNSUPPORTED_LANG', '僅支援自動產生 zh-CN 翻譯（英文需手動）', 400);
  }

  const post = await c.env.DB.prepare(
    `SELECT title, excerpt, content_md, content_html, toc, seo_keywords FROM posts WHERE id = ?`
  ).bind(id).first<{
    title: string; excerpt: string; content_md: string;
    content_html: string; toc: string | null; seo_keywords: string;
  }>();
  if (!post) return errorResponse(c, 'NOT_FOUND', 'post not found', 404);

  await upsertPostTranslation(c.env.DB, id, 'zh-CN', {
    title: t2s(post.title),
    excerpt: t2s(post.excerpt),
    content_md: t2s(post.content_md),
    content_html: t2s(post.content_html),
    toc: post.toc,
    seo_keywords: post.seo_keywords,
    auto_converted: true,
  });

  return c.json({ ok: true, auto_converted: true });
});

r.put('/:id/translations/:lang', async (c) => {
  const id = parseId(c.req.param('id'));
  const lang = c.req.param('lang') as TranslationLang;
  if (!id || (lang !== 'zh-CN' && lang !== 'en')) {
    return errorResponse(c, 'INVALID_PARAMS', 'invalid id or lang', 400);
  }

  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) return errorResponse(c, 'INVALID_JSON', 'invalid json', 400);

  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const excerpt = typeof body.excerpt === 'string' ? body.excerpt.trim() : '';
  const contentMd = typeof body.content_md === 'string' ? body.content_md : '';
  const seoKeywords = parseSeoKeywords(body.seo_keywords) ?? '';

  if (!title || !contentMd) {
    return errorResponse(c, 'MISSING_FIELDS', 'title 和 content_md 為必填', 400);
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

r.delete('/:id/translations/:lang', async (c) => {
  const id = parseId(c.req.param('id'));
  const lang = c.req.param('lang') as TranslationLang;
  if (!id || (lang !== 'zh-CN' && lang !== 'en')) {
    return errorResponse(c, 'INVALID_PARAMS', 'invalid id or lang', 400);
  }

  await deletePostTranslation(c.env.DB, id, lang);
  return c.json({ ok: true });
});

export default r;
