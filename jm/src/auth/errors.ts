import { isAccountSession, loadSession, type Session } from "./session";

export function isAuthExpiredError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  if (/\b(?:HTTP_STATUS|API_CODE)=401\b/.test(msg)) return true;
  if (/\b(?:please\s+(?:log\s*in|sign\s*in)|not\s+logged\s+in)\b/i.test(msg)) return true;
  if (/\b(?:(?:login|log\s+in|token)(?:\s+(?:is|has))?\s+(?:required|invalid|expired)|(?:invalid|expired)\s+(?:login|token))\b/i.test(msg)) return true;

  const compact = msg.replace(/\s+/g, "");
  return /(?:[请請](?:先|重新)?|未)(?:登[录入錄])|(?:登[录入錄](?:[状狀][态態]|[凭憑][证證])?|token|令牌)(?:已|已經|已经)?(?:[无無]效|失效|[过過]期)/i.test(compact);
}

export const AUTH_EXPIRED_MESSAGE = "登录已过期，请重新登录";

export function isRouteUnreachableError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /^\s*(?:Error:\s*)?ROUTE_UNREACHABLE:/i.test(msg);
}

export function isSubmitUnknownError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /^\s*(?:Error:\s*)?SUBMIT_UNKNOWN:/i.test(msg);
}

export function stripTransportPrefix(msg: string): string {
  return msg.replace(/^\s*(?:Error:\s*)?(?:ROUTE_UNREACHABLE|SUBMIT_UNKNOWN):\s*/i, "").trim();
}

export function requestErrorText(error: unknown): string {
  if (isAuthExpiredError(error)) return AUTH_EXPIRED_MESSAGE;
  const raw = error instanceof Error ? error.message : String(error);
  if (isSubmitUnknownError(error)) return stripTransportPrefix(raw) || "提交结果未知，请刷新核对后再操作";
  if (isRouteUnreachableError(error)) return stripTransportPrefix(raw) || "网络连接失败";
  return raw;
}

export async function actionErrorText(error: unknown, onAuthExpired: () => Promise<boolean>): Promise<string> {
  if (isAuthExpiredError(error) && await onAuthExpired()) return "登录已刷新，请重新操作";
  return requestErrorText(error);
}

function sessionFingerprint(session: Session | null): string {
  return session ? JSON.stringify([session.user.uid, session.savedAt, session.cookies.AVS]) : "";
}

export async function refreshSessionForRetry(
  previous: Session | null,
  onAuthExpired: () => void | Promise<boolean>,
): Promise<boolean> {
  const uid = isAccountSession(previous) ? String(previous.user.uid).trim() : null;
  const sameAccount = (current: Session | null) =>
    uid === null || (isAccountSession(current) && String(current.user.uid).trim() === uid);
  const current = loadSession();
  if (!sameAccount(current)) return false;
  if (isAccountSession(current) && sessionFingerprint(current) !== sessionFingerprint(previous)) return true;
  return await onAuthExpired() === true && sameAccount(loadSession());
}

export async function retryAfterAuthRefresh<T>(
  request: () => Promise<T>,
  onAuthExpired: () => void | Promise<boolean>,
): Promise<T> {
  const previous = loadSession();
  try {
    return await request();
  } catch (error) {
    if (isAuthExpiredError(error) && await refreshSessionForRetry(previous, onAuthExpired)) return request();
    throw error;
  }
}
