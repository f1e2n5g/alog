/**
 * renderAndSavePost — 把「render markdown → 存文章 → 自動同步 zh-CN 翻譯」
 * 原本散在 4 個 handler（admin POST、admin PUT、v1 POST、v1 PUT）的邏輯收斂到一處。
 *
 * 行為：
 * - 呼叫 renderMarkdown 算 html / excerpt / readingMinutes / toc / hyperframes
 * - 呼叫 createPost 或 updatePost（取決於 existingId）
 * - 自動同步 zh-CN 翻譯：
 *   - 新文章 → 一律建（auto_converted=true）
 *   - 更新文章 → 只在現有翻譯是 auto_converted 時覆蓋（避免覆蓋人工校對）
 *
 * 注意：slug 唯一性、status 限制（v1 只准改 draft）等「業務規則」檢查仍由
 * 上層 handler 負責，本 helper 只負責「render + save + auto-translate」。
 */

import {
  createPost,
  updatePost,
  getPostTranslation,
  upsertPostTranslation,
  type PostStatus,
  type Channel,
  type TranslationLang,
} from '@lib/db';
import { renderMarkdown } from '@lib/markdown';
import { t2s } from '@lib/t2s';
import { asString, asBoolInt, parseSeoKeywords } from '../validate';
import { ApiError } from '../errors';
import type { Bindings } from '../context';

export type PostBody = {
  title: string;
  slug: string;
  channel: Channel | string;
  content_md: string;
  excerpt?: string;
  cover_key?: string | null;
  featured?: boolean | number;
  status?: PostStatus;
  publish_at?: string;
  /** zh-CN SEO keywords（也會寫進主表） */
  seo_keywords?: string;
};

export type RenderedPost = {
  html: string;
  excerpt: string;
  readingMinutes: number;
  toc: string; // JSON 序列化後的字串
  hasHyperframes: boolean;
  hyperframesPoster: string | null;
};

export type SaveResult = {
  id: number;
  rendered: RenderedPost;
  status: PostStatus;
  publishedAt: string | null;
};

/**
 * @param env — Cloudflare bindings
 * @param body — POST/PUT 進來的文章欄位
 * @param existingId — 若為 undefined 則建立新文章；給值則更新
 * @param options.publishAtOverride — 強迫 published_at（例如排程發布）
 * @param options.defaultStatus — 沒有 status 時的預設（admin 預設 'draft'；v1 強制 'draft'）
 */
export async function renderAndSavePost(
  env: Bindings,
  body: PostBody,
  existingId: number | undefined,
  options: {
    publishAtOverride?: string | null;
    defaultStatus?: PostStatus;
  } = {}
): Promise<SaveResult> {
  const { defaultStatus = 'draft' } = options;
  const rendered = await renderPost(body.content_md);

  const status: PostStatus = body.status ?? defaultStatus;
  let publishedAt: string | null = options.publishAtOverride ?? null;
  if (status === 'published' && !publishedAt) {
    publishedAt = new Date().toISOString();
  } else if (status === 'scheduled' && typeof body.publish_at === 'string') {
    publishedAt = body.publish_at;
  }

  const seoKeywords = asString(body.seo_keywords).trim().slice(0, 500);
  const featured = asBoolInt(body.featured);
  const excerpt = asString(body.excerpt).trim() || rendered.excerpt;
  const coverKey = body.cover_key ?? null;

  const dbRow = {
    title: body.title,
    slug: body.slug,
    channel: body.channel as Channel,
    excerpt,
    content_md: body.content_md,
    content_html: rendered.html,
    toc: rendered.toc,
    seo_keywords: seoKeywords,
    cover_key: coverKey,
    reading_minutes: rendered.readingMinutes,
    status,
    featured,
    published_at: publishedAt,
    has_hyperframes: rendered.hasHyperframes ? 1 : 0,
    hyperframes_poster: rendered.hyperframesPoster,
  };

  let id: number;
  if (existingId) {
    await updatePost(env.DB, existingId, dbRow);
    id = existingId;
  } else {
    id = await createPost(env.DB, dbRow);
  }

  // 自動同步 zh-CN 翻譯
  await autoSyncZhCN(env, id, body, rendered, existingId);

  return { id, rendered, status, publishedAt };
}

async function renderPost(contentMd: string): Promise<RenderedPost> {
  const { html, excerpt, readingMinutes, toc, hasHyperframes, hyperframesPoster } =
    await renderMarkdown(contentMd);
  return {
    html,
    excerpt,
    readingMinutes,
    toc: JSON.stringify(toc),
    hasHyperframes: Boolean(hasHyperframes),
    hyperframesPoster: hyperframesPoster ?? null,
  };
}

async function autoSyncZhCN(
  env: Bindings,
  id: number,
  body: PostBody,
  rendered: RenderedPost,
  existingId: number | undefined
): Promise<void> {
  const lang: TranslationLang = 'zh-CN';

  if (!existingId) {
    // 新文章：直接寫入（auto_converted=true）
    await upsertPostTranslation(env.DB, id, lang, {
      title: t2s(body.title),
      excerpt: t2s(body.excerpt ?? rendered.excerpt),
      content_md: t2s(body.content_md),
      content_html: t2s(rendered.html),
      toc: rendered.toc,
      seo_keywords: asString(body.seo_keywords).trim().slice(0, 500),
      auto_converted: true,
    });
    return;
  }

  // 更新：只覆蓋「自動翻譯」的，保留人工校對
  const existing = await getPostTranslation(env.DB, id, lang);
  if (existing && existing.auto_converted) {
    await upsertPostTranslation(env.DB, id, lang, {
      title: t2s(body.title),
      excerpt: t2s(body.excerpt ?? rendered.excerpt),
      content_md: t2s(body.content_md),
      content_html: t2s(rendered.html),
      toc: rendered.toc,
      seo_keywords: asString(body.seo_keywords).trim().slice(0, 500),
      auto_converted: true,
    });
  }
}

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
