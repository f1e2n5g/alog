/**
 * 輸入驗證（零依賴）
 * - 取代原本散落的 `as Record<string, unknown>` 與重複 if-check
 * - 每個 route 自行用 requireFields / pick / isString / isNumber 組成強型別更新物件
 */

export type Validator<T> = (v: unknown) => v is T;

export const isString: Validator<string> = (v): v is string => typeof v === 'string';
export const isNumber: Validator<number> = (v): v is number =>
  typeof v === 'number' && Number.isFinite(v);
export const isBoolean: Validator<boolean> = (v): v is boolean => typeof v === 'boolean';
export const isStringArray: Validator<string[]> = (v): v is string[] =>
  Array.isArray(v) && v.every(isString);

/** 給定物件與必要欄位清單，回傳缺少的欄位名稱（空陣列 = 全部齊全） */
export function requireFields(obj: Record<string, unknown>, keys: string[]): string[] {
  return keys.filter((k) => obj[k] === undefined || obj[k] === null || obj[k] === '');
}

/** 從物件中挑出白名單欄位，回傳新物件（不會改動原物件） */
export function pick<T extends object, K extends keyof T>(
  obj: T,
  keys: readonly K[]
): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const k of keys) {
    if (k in obj) out[k] = obj[k];
  }
  return out;
}

/** 解析整數 ID（query string 進來的字串要轉成 number） */
export function parseId(raw: string | undefined | null): number {
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** 安全把任何東西轉成 string（處理 null / undefined） */
export function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

/** 安全把任何東西轉成 boolean（D1 不接受 boolean，要轉 0/1） */
export function asBoolInt(v: unknown): 0 | 1 {
  return v ? 1 : 0;
}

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
