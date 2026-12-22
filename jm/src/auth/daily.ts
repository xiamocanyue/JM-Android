import { invoke } from "@tauri-apps/api/core";
import { mutate } from "swr";
import { isAccountSession, loadSession, type Session } from "./session";
import {
  isAuthExpiredError,
  isRouteUnreachableError,
  isSubmitUnknownError,
  refreshSessionForRetry,
  retryAfterAuthRefresh,
} from "./errors";
import { readJsonStorage, writeJsonStorage } from "../utils/storage";

type Refresh = () => Promise<boolean>;
export type CalendarCell = { date: string; signed: boolean | null; bonus: boolean };
export type DailyInfo = {
  daily_id?: string | number; event_name?: string; currentProgress?: string | number;
  three_days_coin?: string | number; three_days_exp?: string | number;
  seven_days_coin?: string | number; seven_days_exp?: string | number;
  record?: CalendarCell[][]; error?: string; oldStep?: string | number;
};

export function dayKey() {
  const now = new Date();
  return [now.getFullYear(), now.getMonth()+1, now.getDate()].join("-");
}

const logKey = "jm_diagnostics_v1";
export type Diagnostic = { time: number; event: string };
export function diagnostics(): Diagnostic[] {
  const rows = readJsonStorage<Diagnostic[]>(logKey);
  return Array.isArray(rows) ? rows.slice(0,30) : [];
}
// Store fixed event labels only. Do not record responses, URLs, cookies or identifiers.
export function recordEvent(event: string) {
  writeJsonStorage(logKey, [{time:Date.now(), event}, ...diagnostics()].slice(0,30));
  window.dispatchEvent(new Event("jm:diagnostics"));
}
export function failureReason(err: unknown) {
  const msg = String(err);
  if (isAuthExpiredError(err)) return "登录已过期";
  if (isRouteUnreachableError(err)) return "网络连接失败";
  if (isSubmitUnknownError(err)) return "签到结果未确认，请打开签到页核对";
  if (/timeout|timed out|超时/i.test(msg)) return "网络超时";
  if (/network|connect|offline|request failed|网络/i.test(msg)) return "网络连接失败";
  if (/凭据|密钥|账号已切换|信息不完整|签到结果未确认|签到活动/.test(msg)) return msg.replace(/^Error: /,"").slice(0,30);
  return "服务暂时不可用";
}

export function parseReward(msg: string) {
  return { coin: /J\s*coin\s*[:：]\s*(\d+)/i.exec(msg)?.[1] ?? "",
    exp: /EXP\s*[:：]\s*(\d+)/i.exec(msg)?.[1] ?? "" };
}
export function isSignedToday(info?: DailyInfo) {
  return info?.error === "finished" || !!info?.record?.some(week =>
    week.some(cell => Number(cell.date) === new Date().getDate() && cell.signed === true));
}
function account(uid: string) {
  const session = loadSession();
  if (!isAccountSession(session) || String(session.user.uid).trim() !== uid) throw Error("账号已切换");
  return session;
}
function normalizeDaily(raw: any): DailyInfo {
  const data = raw?.data ?? raw;
  const message = String(data?.msg ?? data?.message ?? data?.error ?? "");
  if (isAuthExpiredError(message)) throw Error("HTTP_STATUS=401");
  const weeks = data?.record ?? data?.records;
  if (!data || typeof data !== "object") throw Error("签到信息不完整");
  const record: CalendarCell[][] = Array.isArray(weeks) ? weeks.filter(Array.isArray).map(week =>
    week.map((cell:any) => ({
      ...cell, date: String(cell?.date ?? ""),
      signed: [true,1,"1","true"].includes(cell?.signed) ? true :
        [false,0,"0","false"].includes(cell?.signed) ? false : null
    }))) : [];
  return { ...data, record, daily_id: data.daily_id ?? data.dailyId ?? data.dailyID };
}

const reads = new Map<string,Promise<DailyInfo>>();
export function readDaily(uid:string, refresh:Refresh) {
  const session = account(uid);
  const key = uid + ":" + dayKey() + ":" + session.savedAt;
  const pending = reads.get(key);
  if (pending) return pending;
  const task = retryAfterAuthRefresh(async () => {
    const raw = await invoke("api_daily",{userId:uid,cookies:account(uid).cookies});
    account(uid);
    return normalizeDaily(raw);
  },refresh).finally(()=>reads.delete(key));
  reads.set(key,task);
  return task;
}

type Result = { already:boolean; coin:string; exp:string; message:string };
const checks = new Map<string,Promise<Result>>();
const uncertain = new Set<string>();
export const completed = new Set<string>();
function valid(session:Session,uid:string) {
  return session.savedAt === account(uid).savedAt;
}
async function submit(uid:string, key:string, refresh:Refresh, manual:boolean):Promise<Result> {
  const already = {already:true,coin:"",exp:"",message:"今天已签到"};
  for (let attempt=0; attempt<2; attempt++) {
    const info = await readDaily(uid, refresh);
    if (isSignedToday(info)) return already;
    const dailyId = String(info.daily_id ?? "").trim();
    if (!dailyId || dailyId==="0") throw Error("签到信息不完整");
    if (uncertain.has(key) && !manual) throw Error("签到结果未确认，请打开签到页核对");
    const previous = account(uid);
    if (key !== uid+":"+dayKey()) throw Error("签到活动已跨天，请刷新");
    try {
      const raw = await invoke<any>("api_daily_check",{userId:uid,dailyId,cookies:previous.cookies});
      const data = raw?.data ?? raw;
      const message = String(data?.msg ?? data?.message ?? raw?.msg ?? "");
      if (isAuthExpiredError(message)) throw Error("HTTP_STATUS=401");
      const reward = parseReward(message);
      if (reward.coin || reward.exp) return {already:false,...reward,message};
      if (/已(?:经|經)?\s*[签簽]\s*到|[签簽]到[过過]|今日已完成/.test(message) || data?.error==="finished") return already;
    } catch (err) {
      if (isAuthExpiredError(err)) {
        if (!attempt && await refreshSessionForRetry(previous,refresh)) continue;
        throw err;
      }
      if (isRouteUnreachableError(err)) {
        // Explicit pre-send connection failure across all routes: safe to retry later.
        recordEvent("签到线路不可达，等待网络恢复");
        throw err;
      }
      recordEvent("签到提交后核对状态");
    }
    // A lost POST response / SUBMIT_UNKNOWN / unknown payload does not mean the server did not process it.
    uncertain.add(key);
    if (valid(previous,uid) && isSignedToday(await readDaily(uid,refresh))) {
      return {...already,already:false,message:"已核实今日签到"};
    }
    throw Error("签到结果未确认，请刷新后重试");
  }
  throw Error("签到信息不完整");
}

export function checkIn(uid:string, refresh:Refresh, manual=false) {
  const key = uid+":"+dayKey();
  const pending = checks.get(key);
  if (pending) return pending;
  const task = submit(uid,key,refresh,manual).then(result=>{
    account(uid);
    completed.add(key);
    uncertain.delete(key);
    recordEvent(result.already?"今日已签到":"签到成功");
    void mutate(["daily",uid], undefined, {revalidate:true});
    return result;
  }).catch(err=>{
    recordEvent(isAuthExpiredError(err)?"签到会话过期":"签到未完成");
    throw err;
  }).finally(()=>checks.delete(key));
  checks.set(key,task);
  return task;
}
