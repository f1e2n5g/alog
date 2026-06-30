/**
 * D1 資料庫查詢函式庫
 * 所有查詢使用參數化語句，避免 SQL 注入
 */

import { escapeLike } from './api/validate';

export type Channel = string;
export type PostStatus = 'draft' | 'published' | 'archived' | 'scheduled';
export type TranslationLang = 'zh-CN' | 'en';

export interface PostTranslation {
  id: number;
  post_id: number;
  lang: TranslationLang;
  title: string;
  excerpt: string;
  content_md: string;
  content_html: string;
  toc: string | null;
  seo_keywords: string;
  auto_converted: number;
  created_at: string;
  updated_at: string;
}

export interface ChannelRow {
  slug: string;
  name: string;
  icon: string;
  description: string;
  color: string;
  sort_order: number;
  created_at: string;
}

export interface Post {
  id: number;
  slug: string;
  title: string;
  channel: Channel;
  excerpt: string;
  content_md: string;
  content_html: string;
  toc: string | null;
  seo_keywords: string;
  cover_key: string | null;
  reading_minutes: number;
  status: PostStatus;
  featured: number;
  featured_order: number;
  views: number;
  claps: number;
  published_at: string | null;
  created_at: string;
  updated_at: string;
  /** hyperframes 標記：第一張 poster URL，給 <link rel=preload> 用 */
  has_hyperframes?: number;
  hyperframes_poster?: string | null;
  tags?: Tag[];
  /** i18n：當前正在顯示的語言（zh-TW=原文, zh-CN=簡中, en=英文） */
  display_lang?: 'zh-TW' | 'zh-CN' | 'en';
  /** i18n：true 表示目標語言沒有翻譯，內容 fallback 到 zh-TW 原文 */
  is_fallback?: boolean;
  /** i18n：可用的翻譯清單（給 hreflang 與切換器用） */
  available_translations?: TranslationLang[];
}

export interface Tag {
  id: number;
  name: string;
  slug: string;
}

export interface Comment {
  id: number;
  post_id: number;
  parent_id: number | null;
  author_name: string;
  author_email_hash: string | null;
  content: string;
  status: 'pending' | 'approved' | 'spam';
  created_at: string;
  replies?: Comment[];
}

export const SHARE_PLATFORMS = [
  'copy',
  'line',
  'facebook',
  'threads',
  'telegram',
  'x',
  'weibo',
  'douyin',
  'xiaohongshu',
  'wechat',
  'qq',
  'zhihu',
  'whatsapp',
] as const;

export type SharePlatform = typeof SHARE_PLATFORMS[number];

// ── 文章查詢 ──────────────────────────────────────

/**
 * 把翻譯套用到單一文章（in-place 複製）。
 * 沒有對應翻譯時，保留原 zh-TW 內容（並標 is_fallback=true）。
 */
async function applyTranslation(
  db: D1Database,
  post: Post,
  lang: 'zh-TW' | 'zh-CN' | 'en'
): Promise<Post> {
  if (lang === 'zh-TW') {
    return { ...post, display_lang: 'zh-TW', is_fallback: false };
  }
  const trLang = lang as 'zh-CN' | 'en';
  const [tr, available] = await Promise.all([
    getPostTranslation(db, post.id, trLang),
    getAvailableTranslations(db, post.id),
  ]);
  if (tr) {
    return {
      ...post,
      title: tr.title,
      excerpt: tr.excerpt,
      content_md: tr.content_md,
      content_html: tr.content_html,
      toc: tr.toc,
      seo_keywords: tr.seo_keywords,
      display_lang: lang,
      is_fallback: false,
      available_translations: available,
    };
  }
  return {
    ...post,
    display_lang: lang,
    is_fallback: true,
    available_translations: available,
  };
}

/** 批次把翻譯套用到多篇文章（用 IN 撈翻譯，減少查詢次數） */
export async function applyTranslations(
  db: D1Database,
  posts: Post[],
  lang: 'zh-TW' | 'zh-CN' | 'en'
): Promise<Post[]> {
  if (!posts.length) return posts;
  if (lang === 'zh-TW') {
    return posts.map(p => ({ ...p, display_lang: 'zh-TW', is_fallback: false }));
  }
  const ids = posts.map(p => p.id);
  const placeholders = ids.map(() => '?').join(',');
  const trMap = new Map<number, PostTranslation>();
  const { results: trs } = await db.prepare(
    `SELECT * FROM post_translations WHERE lang = ? AND post_id IN (${placeholders})`
  ).bind(lang, ...ids).all<PostTranslation>();
  for (const tr of trs ?? []) trMap.set(tr.post_id, tr);

  // 順便撈每篇文章的可用翻譯清單（給 hreflang / 切換器用）
  const { results: availRows } = await db.prepare(
    `SELECT post_id, lang FROM post_translations WHERE post_id IN (${placeholders})`
  ).bind(...ids).all<{ post_id: number; lang: TranslationLang }>();
  const availMap = new Map<number, TranslationLang[]>();
  for (const r of availRows ?? []) {
    const arr = availMap.get(r.post_id) ?? [];
    arr.push(r.lang);
    availMap.set(r.post_id, arr);
  }

  return posts.map(p => {
    const tr = trMap.get(p.id);
    if (tr) {
      return {
        ...p,
        title: tr.title,
        excerpt: tr.excerpt,
        content_md: tr.content_md,
        content_html: tr.content_html,
        toc: tr.toc,
        seo_keywords: tr.seo_keywords,
        display_lang: lang,
        is_fallback: false,
        available_translations: availMap.get(p.id) ?? [],
      };
    }
    return {
      ...p,
      display_lang: lang,
      is_fallback: true,
      available_translations: availMap.get(p.id) ?? [],
    };
  });
}

export async function getPublishedPosts(
  db: D1Database,
  opts: {
    channel?: Channel;
    limit?: number;
    offset?: number;
    featured?: boolean;
    tagSlug?: string;
    lang?: 'zh-TW' | 'zh-CN' | 'en';
  } = {}
): Promise<Post[]> {
  const { channel, limit = 20, offset = 0, featured, tagSlug, lang } = opts;

  let query = `
    SELECT p.* FROM posts p
    ${tagSlug ? 'JOIN post_tags pt ON p.id = pt.post_id JOIN tags t ON pt.tag_id = t.id' : ''}
    WHERE p.status = 'published'
      AND p.deleted_at IS NULL
      ${channel ? "AND p.channel = ?" : ""}
      ${featured !== undefined ? "AND p.featured = ?" : ""}
      ${tagSlug ? "AND t.slug = ?" : ""}
    ORDER BY ${featured ? "p.featured_order ASC, p.published_at DESC" : "p.published_at DESC"}
    LIMIT ? OFFSET ?
  `;

  const params: (string | number)[] = [];
  if (channel) params.push(channel);
  if (featured !== undefined) params.push(featured ? 1 : 0);
  if (tagSlug) params.push(tagSlug);
  params.push(limit, offset);

  const { results } = await db.prepare(query).bind(...params).all<Post>();
  const list = results ?? [];
  if (lang) return applyTranslations(db, list, lang);
  return list;
}

export async function getPostBySlug(
  db: D1Database,
  slug: string,
  lang?: 'zh-CN' | 'en'
): Promise<Post | null> {
  const post = await db
    .prepare(`SELECT * FROM posts WHERE slug = ? AND deleted_at IS NULL`)
    .bind(slug)
    .first<Post>();

  if (!post) return null;

  const tags = await getPostTags(db, post.id);
  const available = await getAvailableTranslations(db, post.id);

  // 預設語言（zh-TW）= 原始內容
  if (!lang) {
    return { ...post, tags, display_lang: 'zh-TW', is_fallback: false, available_translations: available };
  }

  // 目標語言：查翻譯表
  const tr = await getPostTranslation(db, post.id, lang);
  if (tr) {
    return {
      ...post,
      title: tr.title,
      excerpt: tr.excerpt,
      content_md: tr.content_md,
      content_html: tr.content_html,
      toc: tr.toc,
      seo_keywords: tr.seo_keywords,
      tags,
      display_lang: lang,
      is_fallback: false,
      available_translations: available,
    };
  }

  // 沒有翻譯 → fallback 到原文
  return { ...post, tags, display_lang: lang, is_fallback: true, available_translations: available };
}

export async function getPostById(db: D1Database, id: number): Promise<Post | null> {
  const post = await db
    .prepare(`SELECT * FROM posts WHERE id = ? AND deleted_at IS NULL`)
    .bind(id)
    .first<Post>();

  if (!post) return null;

  const tags = await getPostTags(db, post.id);
  return { ...post, tags };
}

export async function getAdjacentPosts(
  db: D1Database,
  publishedAt: string,
  channel: Channel,
  lang?: 'zh-TW' | 'zh-CN' | 'en'
): Promise<{ prev: Post | null; next: Post | null }> {
  const [prev, next] = await Promise.all([
    db.prepare(`
      SELECT id, slug, title, channel FROM posts
      WHERE status = 'published' AND deleted_at IS NULL
        AND channel = ? AND published_at < ?
      ORDER BY published_at DESC LIMIT 1
    `).bind(channel, publishedAt).first<Post>(),
    db.prepare(`
      SELECT id, slug, title, channel FROM posts
      WHERE status = 'published' AND deleted_at IS NULL
        AND channel = ? AND published_at > ?
      ORDER BY published_at ASC LIMIT 1
    `).bind(channel, publishedAt).first<Post>(),
  ]);

  if (!lang) return { prev: prev ?? null, next: next ?? null };
  const [prevTr, nextTr] = await Promise.all([
    prev ? applyTranslation(db, prev, lang) : Promise.resolve(null),
    next ? applyTranslation(db, next, lang) : Promise.resolve(null),
  ]);
  return { prev: prevTr, next: nextTr };
}

export async function getRelatedPosts(
  db: D1Database,
  postId: number,
  tagIds: number[],
  limit = 3,
  lang?: 'zh-TW' | 'zh-CN' | 'en'
): Promise<Post[]> {
  if (!tagIds.length) return [];

  const placeholders = tagIds.map(() => '?').join(',');
  const { results } = await db.prepare(`
    SELECT p.id, p.slug, p.title, p.channel, p.excerpt, p.reading_minutes, p.published_at, p.cover_key
    FROM posts p
    JOIN post_tags pt ON p.id = pt.post_id
    WHERE pt.tag_id IN (${placeholders})
      AND p.id != ?
      AND p.status = 'published'
      AND p.deleted_at IS NULL
    GROUP BY p.id
    ORDER BY COUNT(*) DESC, p.published_at DESC
    LIMIT ?
  `).bind(...tagIds, postId, limit).all<Post>();

  const list = results ?? [];
  if (lang) return applyTranslations(db, list, lang);
  return list;
}

export async function searchPosts(
  db: D1Database,
  query: string,
  channel?: Channel,
  limit = 20,
  offset = 0,
  lang?: 'zh-TW' | 'zh-CN' | 'en'
): Promise<Post[]> {
  const q = query.trim();
  if (!q) return [];

  // 用 LIKE 跑多源搜尋（原文 + 兩種翻譯），不依賴 FTS5 是否建好／是否有觸發器同步
  // 大小寫不敏感 + escape 特殊字元，避免 % 與 _ 被當 wildcard
  const likePattern = `%${q.replace(/[\\%_]/g, m => '\\' + m)}%`;
  const channelClause = channel ? 'AND p.channel = ?' : '';

  const { results } = await db.prepare(`
    SELECT DISTINCT p.id, p.slug, p.title, p.channel, p.excerpt, p.reading_minutes, p.published_at
    FROM posts p
    LEFT JOIN post_translations t_zh ON t_zh.post_id = p.id AND t_zh.lang = 'zh-CN'
    LEFT JOIN post_translations t_en ON t_en.post_id = p.id AND t_en.lang = 'en'
    WHERE p.status = 'published'
      AND p.deleted_at IS NULL
      AND (
        p.title LIKE ? ESCAPE '\\' OR p.excerpt LIKE ? ESCAPE '\\' OR p.content_md LIKE ? ESCAPE '\\'
        OR t_zh.title LIKE ? ESCAPE '\\' OR t_zh.excerpt LIKE ? ESCAPE '\\' OR t_zh.content_md LIKE ? ESCAPE '\\'
        OR t_en.title LIKE ? ESCAPE '\\' OR t_en.excerpt LIKE ? ESCAPE '\\' OR t_en.content_md LIKE ? ESCAPE '\\'
      )
      ${channelClause}
    ORDER BY p.published_at DESC
    LIMIT ? OFFSET ?
  `).bind(
    likePattern, likePattern, likePattern,
    likePattern, likePattern, likePattern,
    likePattern, likePattern, likePattern,
    ...(channel ? [channel] : []),
    limit, offset
  ).all<Post>();

  const list = results ?? [];
  if (lang) return applyTranslations(db, list, lang);
  return list;
}

export async function getChannelStats(db: D1Database): Promise<Record<string, number>> {
  const { results } = await db.prepare(`
    SELECT channel, COUNT(*) as count FROM posts
    WHERE status = 'published' AND deleted_at IS NULL
    GROUP BY channel
  `).all<{ channel: string; count: number }>();

  const stats: Record<string, number> = {};
  for (const row of results ?? []) {
    stats[row.channel] = row.count;
  }
  return stats;
}

/** 熱門文章：依 (claps*3 + views) 加權排序 */
export async function getPopularPosts(db: D1Database, limit = 10): Promise<Post[]> {
  const { results } = await db.prepare(`
    SELECT id, slug, title, channel, excerpt, reading_minutes, published_at, cover_key, views, claps
    FROM posts
    WHERE status = 'published' AND deleted_at IS NULL
    ORDER BY (claps * 3 + views) DESC, published_at DESC
    LIMIT ?
  `).bind(limit).all<Post>();
  return results ?? [];
}

/** 歸檔：依年月分組的文章 */
export async function getArchive(db: D1Database): Promise<{ ym: string; posts: Post[] }[]> {
  const { results } = await db.prepare(`
    SELECT id, slug, title, channel, published_at,
           substr(published_at, 1, 7) as ym
    FROM posts
    WHERE status = 'published' AND deleted_at IS NULL AND published_at IS NOT NULL
    ORDER BY published_at DESC
  `).all<Post & { ym: string }>();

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
}

/** 依 slug 取單一標籤 */
export async function getTagBySlug(db: D1Database, slug: string): Promise<Tag | null> {
  const tag = await db.prepare(`SELECT * FROM tags WHERE slug = ?`).bind(slug).first<Tag>();
  return tag ?? null;
}

// ── 標籤 ──────────────────────────────────────────

export async function getPostTags(db: D1Database, postId: number): Promise<Tag[]> {
  const { results } = await db.prepare(`
    SELECT t.* FROM tags t
    JOIN post_tags pt ON t.id = pt.tag_id
    WHERE pt.post_id = ?
    ORDER BY t.name
  `).bind(postId).all<Tag>();
  return results ?? [];
}

export async function getAllTags(db: D1Database): Promise<(Tag & { count: number })[]> {
  const { results } = await db.prepare(`
    SELECT t.*, COUNT(pt.post_id) as count
    FROM tags t
    LEFT JOIN post_tags pt ON t.id = pt.tag_id
    LEFT JOIN posts p ON pt.post_id = p.id AND p.status = 'published' AND p.deleted_at IS NULL
    GROUP BY t.id
    ORDER BY count DESC, t.name
  `).all<Tag & { count: number }>();
  return results ?? [];
}

// ── 留言 ──────────────────────────────────────────

export async function getApprovedComments(db: D1Database, postId: number): Promise<Comment[]> {
  const { results } = await db.prepare(`
    SELECT id, post_id, parent_id, author_name, author_email_hash, content, created_at
    FROM comments
    WHERE post_id = ? AND status = 'approved'
    ORDER BY created_at ASC
  `).bind(postId).all<Comment>();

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
}

export async function createComment(
  db: D1Database,
  data: {
    post_id: number;
    parent_id?: number | null;
    author_name: string;
    author_email_hash?: string;
    content: string;
    ip_hash?: string;
    status?: 'pending' | 'approved';
  }
): Promise<number> {
  const result = await db.prepare(`
    INSERT INTO comments(post_id, parent_id, author_name, author_email_hash, content, ip_hash, status)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).bind(
    data.post_id,
    data.parent_id ?? null,
    data.author_name,
    data.author_email_hash ?? null,
    data.content,
    data.ip_hash ?? null,
    data.status ?? 'pending',
  ).run();

  return result.meta.last_row_id as number;
}

// ── 拍手 ──────────────────────────────────────────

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

// ── 瀏覽數 ────────────────────────────────────────

export async function incrementViews(db: D1Database, postId: number): Promise<void> {
  await db.prepare(`UPDATE posts SET views = views + 1 WHERE id = ?`).bind(postId).run();
}

// ── 分享計數 ──────────────────────────────────────

export function isSharePlatform(value: string): value is SharePlatform {
  return (SHARE_PLATFORMS as readonly string[]).includes(value);
}

export async function getShareCounts(db: D1Database, postId: number): Promise<Record<SharePlatform, number>> {
  const counts = Object.fromEntries(SHARE_PLATFORMS.map(platform => [platform, 0])) as Record<SharePlatform, number>;
  const { results } = await db.prepare(`
    SELECT platform, count
    FROM post_shares
    WHERE post_id = ?
  `).bind(postId).all<{ platform: SharePlatform; count: number }>();

  for (const row of results ?? []) {
    if (isSharePlatform(row.platform)) counts[row.platform] = row.count;
  }

  return counts;
}

export async function incrementShare(
  db: D1Database,
  postId: number,
  platform: SharePlatform
): Promise<{ platform: SharePlatform; count: number; total: number }> {
  await db.prepare(`
    INSERT INTO post_shares(post_id, platform, count)
    VALUES (?, ?, 1)
    ON CONFLICT(post_id, platform) DO UPDATE SET
      count = count + 1,
      updated_at = datetime('now')
  `).bind(postId, platform).run();

  const row = await db.prepare(`
    SELECT
      (SELECT count FROM post_shares WHERE post_id = ? AND platform = ?) as count,
      (SELECT COALESCE(SUM(count), 0) FROM post_shares WHERE post_id = ?) as total
  `).bind(postId, platform, postId).first<{ count: number; total: number }>();

  return { platform, count: row?.count ?? 0, total: row?.total ?? 0 };
}

// ── 設定 ──────────────────────────────────────────

export async function getSetting(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare(`SELECT value FROM settings WHERE key = ?`).bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function getSettings(db: D1Database): Promise<Record<string, string>> {
  const { results } = await db.prepare(`SELECT key, value FROM settings`).all<{ key: string; value: string }>();
  return Object.fromEntries((results ?? []).map(r => [r.key, r.value]));
}

// ── 後台 CRUD ─────────────────────────────────────

export async function createPost(
  db: D1Database,
  data: Omit<Post, 'id' | 'views' | 'claps' | 'created_at' | 'updated_at' | 'deleted_at' | 'tags' | 'has_hyperframes' | 'hyperframes_poster' | 'featured_order'>
    & { has_hyperframes?: number; hyperframes_poster?: string | null }
): Promise<number> {
  const result = await db.prepare(`
    INSERT INTO posts(slug, title, channel, excerpt, content_md, content_html, toc, seo_keywords, cover_key,
      reading_minutes, status, featured, published_at, has_hyperframes, hyperframes_poster)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    data.slug, data.title, data.channel, data.excerpt,
    data.content_md, data.content_html, data.toc ?? null, data.seo_keywords ?? '',
    data.cover_key ?? null,
    data.reading_minutes, data.status, data.featured,
    data.published_at ?? null,
    data.has_hyperframes ?? 0,
    data.hyperframes_poster ?? null,
  ).run();

  return result.meta.last_row_id as number;
}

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

export async function softDeletePost(db: D1Database, id: number): Promise<void> {
  await db.prepare(`UPDATE posts SET deleted_at = datetime('now') WHERE id = ?`).bind(id).run();
}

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

// ── 後台列表 ──────────────────────────────────────

// ── 頻道 ──────────────────────────────────────────

export async function getChannels(db: D1Database): Promise<ChannelRow[]> {
  const { results } = await db.prepare(
    `SELECT * FROM channels ORDER BY sort_order, slug`
  ).all<ChannelRow>();
  return results ?? [];
}

export async function getChannelBySlug(db: D1Database, slug: string): Promise<ChannelRow | null> {
  const row = await db.prepare(`SELECT * FROM channels WHERE slug = ?`).bind(slug).first<ChannelRow>();
  return row ?? null;
}

export async function createChannel(
  db: D1Database,
  data: { slug: string; name: string; icon?: string; description?: string; color?: string; sort_order?: number }
): Promise<void> {
  await db.prepare(
    `INSERT INTO channels(slug, name, icon, description, color, sort_order) VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(
    data.slug, data.name, data.icon ?? '', data.description ?? '',
    data.color ?? '', data.sort_order ?? 0
  ).run();
}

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

export async function deleteChannel(db: D1Database, slug: string): Promise<void> {
  await db.prepare(`DELETE FROM channels WHERE slug = ?`).bind(slug).run();
}

/** 後台列表可排序的欄位白名單（防止 SQL injection） */
export const ADMIN_POST_SORTS = ['created_at', 'updated_at', 'published_at', 'views', 'claps', 'title'] as const;
export type AdminPostSort = typeof ADMIN_POST_SORTS[number];
export type SortDir = 'asc' | 'desc';

export async function getAdminPosts(
  db: D1Database,
  opts: {
    status?: PostStatus;
    channel?: Channel;
    limit?: number;
    offset?: number;
    search?: string;
    featured?: boolean;
    sort?: AdminPostSort;
    dir?: SortDir;
  } = {}
): Promise<{ posts: Post[]; total: number }> {
  const { status, channel, limit = 20, offset = 0, search, featured } = opts;
  const rawSort = opts.sort ?? 'created_at';
  const rawDir = opts.dir ?? 'desc';
  // 白名單校驗（即使呼叫端傳入怪字串也安全）
  const sort: AdminPostSort = (ADMIN_POST_SORTS as readonly string[]).includes(rawSort)
    ? (rawSort as AdminPostSort)
    : 'created_at';
  const dir: 'ASC' | 'DESC' = rawDir === 'asc' ? 'ASC' : 'DESC';

  const conditions = ['deleted_at IS NULL'];
  const params: (string | number)[] = [];

  if (status) { conditions.push('status = ?'); params.push(status); }
  if (channel) { conditions.push('channel = ?'); params.push(channel); }
  if (featured !== undefined) { conditions.push('featured = ?'); params.push(featured ? 1 : 0); }
  if (search) {
    conditions.push(`(title LIKE ? ESCAPE '\\' OR excerpt LIKE ? ESCAPE '\\')`);
    const like = `%${escapeLike(search)}%`;
    params.push(like, like);
  }

  const where = conditions.join(' AND ');
  // 精選文章保持手動排序（featured_order），但使用者明確選了 views/claps 排序時仍 honor 該選擇
  const orderBy = (featured === true && sort === 'created_at')
    ? 'featured_order ASC, created_at DESC'
    : `${sort} ${dir}, created_at DESC`;

  const [{ results }, countRow] = await Promise.all([
    db.prepare(`SELECT * FROM posts WHERE ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
      .bind(...params, limit, offset).all<Post>(),
    db.prepare(`SELECT COUNT(*) as n FROM posts WHERE ${where}`)
      .bind(...params).first<{ n: number }>(),
  ]);

  return { posts: results ?? [], total: countRow?.n ?? 0 };
}

// ── 翻譯管理（i18n）─────────────────────────────

/** 取得單一文章的單一語言翻譯 */
export async function getPostTranslation(
  db: D1Database,
  postId: number,
  lang: TranslationLang
): Promise<PostTranslation | null> {
  const row = await db.prepare(
    `SELECT * FROM post_translations WHERE post_id = ? AND lang = ?`
  ).bind(postId, lang).first<PostTranslation>();
  return row ?? null;
}

/** 取得單一文章的所有可用翻譯語言清單 */
export async function getAvailableTranslations(
  db: D1Database,
  postId: number
): Promise<TranslationLang[]> {
  const { results } = await db.prepare(
    `SELECT lang FROM post_translations WHERE post_id = ? ORDER BY lang`
  ).bind(postId).all<{ lang: TranslationLang }>();
  return (results ?? []).map(r => r.lang);
}

/** 取得單一文章的所有翻譯（後台用） */
export async function getPostTranslations(
  db: D1Database,
  postId: number
): Promise<PostTranslation[]> {
  const { results } = await db.prepare(
    `SELECT * FROM post_translations WHERE post_id = ? ORDER BY lang`
  ).bind(postId).all<PostTranslation>();
  return results ?? [];
}

/** 批次建立/更新翻譯（upsert） */
export async function upsertPostTranslation(
  db: D1Database,
  postId: number,
  lang: TranslationLang,
  data: {
    title: string;
    excerpt: string;
    content_md: string;
    content_html: string;
    toc: string | null;
    seo_keywords: string;
    auto_converted: boolean;
  }
): Promise<void> {
  await db.prepare(`
    INSERT INTO post_translations(
      post_id, lang, title, excerpt, content_md, content_html, toc, seo_keywords, auto_converted,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    ON CONFLICT(post_id, lang) DO UPDATE SET
      title = excluded.title,
      excerpt = excluded.excerpt,
      content_md = excluded.content_md,
      content_html = excluded.content_html,
      toc = excluded.toc,
      seo_keywords = excluded.seo_keywords,
      auto_converted = excluded.auto_converted,
      updated_at = datetime('now')
  `).bind(
    postId, lang, data.title, data.excerpt,
    data.content_md, data.content_html, data.toc,
    data.seo_keywords, data.auto_converted ? 1 : 0
  ).run();
}

/** 刪除翻譯 */
export async function deletePostTranslation(
  db: D1Database,
  postId: number,
  lang: TranslationLang
): Promise<void> {
  await db.prepare(
    `DELETE FROM post_translations WHERE post_id = ? AND lang = ?`
  ).bind(postId, lang).run();
}

/** 列出有某語言翻譯的 post_id 集合（給 RSS / sitemap 用） */
export async function getPostIdsWithTranslation(
  db: D1Database,
  lang: TranslationLang
): Promise<Set<number>> {
  const { results } = await db.prepare(
    `SELECT post_id FROM post_translations WHERE lang = ?`
  ).bind(lang).all<{ post_id: number }>();
  return new Set((results ?? []).map(r => r.post_id));
}

/** 確保精選文章有 featured_order（未派序時派 max+1） */
export async function ensureFeaturedOrder(db: D1Database, id: number): Promise<void> {
  const row = await db.prepare(`SELECT featured, featured_order FROM posts WHERE id = ?`)
    .bind(id).first<{ featured: number; featured_order: number }>();
  if (!row || row.featured !== 1) return;
  if (row.featured_order > 0) return;
  const max = await db.prepare(
    `SELECT COALESCE(MAX(featured_order), 0) AS m FROM posts WHERE featured = 1 AND deleted_at IS NULL`
  ).first<{ m: number }>();
  await db.prepare(`UPDATE posts SET featured_order = ? WHERE id = ?`)
    .bind((max?.m ?? 0) + 1, id).run();
}

/** 精選文章排序：將指定文章與相鄰文章交換 featured_order */
export async function reorderFeaturedPost(
  db: D1Database,
  id: number,
  direction: 'up' | 'down'
): Promise<boolean> {
  const cur = await db.prepare(
    `SELECT id, featured_order FROM posts WHERE id = ? AND featured = 1 AND deleted_at IS NULL`
  ).bind(id).first<{ id: number; featured_order: number }>();
  if (!cur) return false;

  const neighbor = direction === 'up'
    ? await db.prepare(
        `SELECT id, featured_order FROM posts WHERE featured = 1 AND deleted_at IS NULL AND featured_order < ? ORDER BY featured_order DESC LIMIT 1`
      ).bind(cur.featured_order).first<{ id: number; featured_order: number }>()
    : await db.prepare(
        `SELECT id, featured_order FROM posts WHERE featured = 1 AND deleted_at IS NULL AND featured_order > ? ORDER BY featured_order ASC LIMIT 1`
      ).bind(cur.featured_order).first<{ id: number; featured_order: number }>();
  if (!neighbor) return false;

  await db.batch([
    db.prepare(`UPDATE posts SET featured_order = ? WHERE id = ?`).bind(neighbor.featured_order, cur.id),
    db.prepare(`UPDATE posts SET featured_order = ? WHERE id = ?`).bind(cur.featured_order, neighbor.id),
  ]);
  return true;
}