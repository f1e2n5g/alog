/**
 * 後台 — 留言管理
 * - GET    /api/admin/comments
 * - PUT    /api/admin/comments/:id   (審核)
 * - DELETE /api/admin/comments/:id
 */
import { Hono } from 'hono';
import { requireAdmin } from '../../middlewares/auth';
import { errorResponse } from '../../errors';
import { parseId } from '../../validate';
import type { Bindings } from '../../context';

const r = new Hono<{ Bindings: Bindings }>();
r.use('*', requireAdmin());

r.get('/', async (c) => {
  const status = c.req.query('status') ?? 'pending';
  const page = Math.max(1, Number(c.req.query('page') ?? 1));
  const limit = 30;
  const offset = (page - 1) * limit;

  const [{ results }, countRow] = await Promise.all([
    c.env.DB.prepare(`
      SELECT c.*, p.title as post_title, p.slug as post_slug
      FROM comments c
      JOIN posts p ON c.post_id = p.id
      WHERE c.status = ?
      ORDER BY c.created_at DESC
      LIMIT ? OFFSET ?
    `).bind(status, limit, offset).all(),
    c.env.DB.prepare(`SELECT COUNT(*) as n FROM comments WHERE status = ?`)
      .bind(status).first<{ n: number }>(),
  ]);

  return c.json({ comments: results ?? [], total: countRow?.n ?? 0, page });
});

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

r.delete('/:id', async (c) => {
  const id = parseId(c.req.param('id'));
  if (!id) return errorResponse(c, 'INVALID_ID', 'invalid id', 400);
  const existing = await c.env.DB.prepare(`SELECT id FROM comments WHERE id = ?`)
    .bind(id).first();
  if (!existing) return errorResponse(c, 'NOT_FOUND', 'comment not found', 404);
  await c.env.DB.prepare(`DELETE FROM comments WHERE id = ?`).bind(id).run();
  return c.json({ ok: true });
});

export default r;
