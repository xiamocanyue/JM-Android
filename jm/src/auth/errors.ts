export function isAuthExpiredError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  if (/\b(?:HTTP_STATUS|API_CODE)=401\b/.test(msg)) return true;
  if (/\b(?:please\s+(?:log\s*in|sign\s*in)|not\s+logged\s+in)\b/i.test(msg)) return true;
  if (/\b(?:(?:login|log\s+in|token)(?:\s+(?:is|has))?\s+(?:required|invalid|expired)|(?:invalid|expired)\s+(?:login|token))\b/i.test(msg)) return true;

  const compact = msg.replace(/\s+/g, "");
  return /(?:[请請](?:先|重新)?|未)(?:登[录入錄])|(?:登[录入錄](?:[状狀][态態]|[凭憑][证證])?|token|令牌)(?:已|已經|已经)?(?:[无無]效|失效|[过過]期)/i.test(compact);
}

export const AUTH_EXPIRED_MESSAGE = "登录已过期，请重新登录";

export function requestErrorText(error: unknown): string {
  if (isAuthExpiredError(error)) return AUTH_EXPIRED_MESSAGE;
  return error instanceof Error ? error.message : String(error);
}

export async function actionErrorText(error: unknown, onAuthExpired: () => Promise<boolean>): Promise<string> {
  if (isAuthExpiredError(error) && await onAuthExpired()) return "登录已刷新，请重新操作";
  return requestErrorText(error);
}

export async function retryAfterAuthRefresh<T>(
  request: () => Promise<T>,
  onAuthExpired: () => Promise<boolean>,
): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (isAuthExpiredError(error) && await onAuthExpired()) return request();
    throw error;
  }
}
