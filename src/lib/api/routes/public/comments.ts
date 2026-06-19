/**
 * 公開 — 留言 API
 * - GET  /api/comments?post_id=N
 * - POST /api/comments
 */
import { Hono } from 'hono';
import { getApprovedComments, createComment } from '@lib/db';
import { verifyTurnstile } from '@lib/turnstile';
import { getClientIp, visitorHash, hashEmail } from '@lib/utils';
import { errorResponse } from '../../errors';
import { commentsRateLimit } from '../../middlewares/ratelimit';
import type { Bindings } from '../../context';

const r = new Hono<{ Bindings: Bindings }>();

r.get('/', async (c) => {
  const postId = Number(c.req.query('post_id'));
  if (!postId) return errorResponse(c, 'INVALID_POST_ID', 'post_id 為必填', 400);
  const comments = await getApprovedComments(c.env.DB, postId);
  return c.json(comments);
});

r.post('/', async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body) return errorResponse(c, 'INVALID_JSON', 'invalid json', 400);

  const { post_id, parent_id, author_name, author_email, content, turnstile_token } =
    body as Record<string, unknown>;

  if (!post_id || typeof post_id !== 'number') {
    return errorResponse(c, 'INVALID_POST_ID', 'invalid post_id', 400);
  }
  if (!author_name || typeof author_name !== 'string' || author_name.trim().length < 1 || author_name.length > 50) {
    return errorResponse(c, 'INVALID_AUTHOR_NAME', 'invalid author_name', 400);
  }
  if (!content || typeof content !== 'string' || content.trim().length < 2 || content.length > 2000) {
    return errorResponse(c, 'INVALID_CONTENT', 'invalid content', 400);
  }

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

  const ip = getClientIp(c.req.raw);

  if (!(await commentsRateLimit(c))) {
    return errorResponse(c, 'RATE_LIMITED', 'rate_limited', 429);
  }

  if (!(await verifyTurnstile(c.env.TURNSTILE_SECRET, typeof turnstile_token === 'string' ? turnstile_token : undefined, ip))) {
    return errorResponse(c, 'TURNSTILE_FAILED', 'turnstile_failed', 403);
  }

  const ipHash = visitorHash(ip, c.req.raw.headers.get('User-Agent') ?? '');
  const emailHash = typeof author_email === 'string' && author_email.includes('@')
    ? hashEmail(author_email)
    : undefined;

  const id = await createComment(c.env.DB, {
    post_id,
    parent_id: typeof parent_id === 'number' ? parent_id : null,
    author_name: author_name.trim(),
    author_email_hash: emailHash,
    content: content.trim(),
    ip_hash: ipHash,
    status: 'pending',
  });

  return c.json({ id, status: 'pending' }, 201);
});

export default r;
