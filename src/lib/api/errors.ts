/**
 * 統一錯誤信封（向後相容）
 *
 * 對外形狀：
 *   { error: 'Human readable message', code: 'STRING_CODE', details?: unknown }
 *
 * 設計取捨：
 * - `error` 維持「字串」（跟舊版 `{ error: 'string' }` 一樣），舊消費端
 *   （後台 10 處 `err.error`、前台 `err.error === 'rate_limited'`、外部 v1）
 *   全部繼續可用，零破壞。
 * - 額外加 `code` 給需要機器判斷的消費端（例如區分 RATE_LIMITED / NOT_FOUND）。
 *
 * - ApiError：可在 handler / helper 內 throw，由 app.onError 統一接住
 * - errorResponse：throw-free 的版本，直接從 handler 回傳
 */

export type ApiErrorBody = {
  /** 人類可讀訊息（字串，向後相容舊 `body.error` 用法） */
  error: string;
  /** 機器碼（RATE_LIMITED / NOT_FOUND / ...），新增欄位 */
  code: string;
  details?: unknown;
};

export class ApiError extends Error {
  public readonly code: string;
  public readonly status: number;
  public readonly details?: unknown;

  constructor(code: string, message: string, status = 400, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

type Ctx = { json: (body: unknown, status?: number) => Response };

/** 建構標準錯誤回應（handler 直接 `return errorResponse(c, ...)`） */
export function errorResponse(
  c: Ctx,
  code: string,
  message: string,
  status = 400,
  details?: unknown
): Response {
  const body: ApiErrorBody = {
    error: message,
    code,
    ...(details !== undefined ? { details } : {}),
  };
  return c.json(body, status);
}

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
