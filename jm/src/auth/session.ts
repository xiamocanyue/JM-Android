import { protect, reveal } from "./secrets";
import { readStorage, removeStorage, writeStorage } from "../utils/storage";

export type ApiUserInfo = {
  uid: unknown;
  username: string;
  level_name: string;
  level: number;
  coin: number;
  gender?: string;
  favorites: number;
  can_favorites: number;
  exp?: number;
  next_level_exp?: number;
};

export type LoginResult = {
  user: ApiUserInfo;
  cookies: Record<string, string>;
};

export type Session = LoginResult & {
  savedAt: number;
};

const SESSION_KEY = "jm_session_v1";

export function isUsableSession(value: unknown): value is Session {
  if (!value || typeof value !== "object") return false;
  const s = value as Partial<Session>;
  if (!s.user || typeof s.user !== "object") return false;
  if (typeof (s.user as { username?: unknown }).username !== "string") return false;
  if (!(s.user as { username: string }).username) return false;
  if (!s.cookies || typeof s.cookies !== "object") return false;
  return true;
}

/**
 * 是否是「真实账号」会话。
 *
 * 「跳过登录」存进来的游客会话虽然结构完整，但没有 uid、也没有 cookie，
 * 任何需要登录态的接口（收藏、签到…）都拿不到数据。需要登录态的地方
 * 应该用这个判断，而不是只看 session 是否非空。
 */
export function isAccountSession(value: unknown): value is Session {
  if (!isUsableSession(value)) return false;
  const uid = String(value.user.uid ?? "").trim();
  if (!uid || uid === "guest") return false;
  return Object.values(value.cookies).some(token=>typeof token==="string" && token.trim().length>0);
}

let memory: Session | null = null;
let decoded: {raw:string; session:Session} | null = null;
export function loadSession(): Session | null {
  try {
    if (memory) return memory;
    const raw = readStorage(SESSION_KEY);
    if (!raw) return null;
    if (decoded?.raw===raw) return decoded.session;
    const parsed = JSON.parse(reveal(raw)) as unknown;
    if (!isUsableSession(parsed)) return null;
    if (raw.startsWith("vault:")) decoded = {raw,session:parsed};
    if (!raw.startsWith("vault:") && "JMShell" in window) saveSession(parsed);
    return parsed;
  } catch {
    return null;
  }
}

export function saveSession(session: Session): void {
  try {
    decoded = null;
    memory = session;
    const raw = protect(JSON.stringify(session));
    if (writeStorage(SESSION_KEY, raw)) {
      memory = null;
      if (raw.startsWith("vault:")) decoded = {raw,session};
    }
    else removeStorage(SESSION_KEY);
  } catch {
    removeStorage(SESSION_KEY);
  }
}

export function clearSession(): void {
  decoded = null;
  memory = null;
  removeStorage(SESSION_KEY);
}

