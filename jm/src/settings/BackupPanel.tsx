import BackupPreview from "./BackupPreview";
import {getImgBase} from "../config/endpoints";
import type {SharedBooklist} from "../share/sharedLists";
import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { accountKey, readerUid } from "../reading/account";
import { getAllReadProgress, indexProgress, replaceProgress, type ReadProgress } from "../reading/progress";
import { getFollowedAuthors, normalizeAuthorKey, importFollowedAuthorsBackup } from "../follow/followedAuthors";
import { importMutedRecommendTagsBackup, importPriorityRecommendTagsBackup } from "../recommend/favoriteRecommend";
import { getSharedBooklists, importSharedBooklistsBackup } from "../share/sharedLists";
import { readJsonStorage } from "../utils/storage";
import { pickBackup, shellBridge } from "./exportDir";
import { storePassword } from "../auth/secrets";

const preferences = ["jm_theme_mode","jm_accent","jm_read_wheel_multiplier","jm_read_image_scale",
  "jm_read_max_concurrency","jm_continuous_reading","jm_read_volume_keys","jm_read_immersive",
  "jm_read_night_filter","jm_reader_controls","jm_search_batch_size","jm_search_sort","jm_view_search",
  "jm_view_home_latest","jm_view_history","jm_view_favorites"];
const groups = {
  followedAuthors: ["jm_followed_authors_v1", importFollowedAuthorsBackup],
  mutedRecommendTags: ["jm_recommend_muted_tags_v1", importMutedRecommendTagsBackup],
  priorityRecommendTags: ["jm_recommend_priority_tags_v1", importPriorityRecommendTagsBackup],
} as const;
const fields = Object.keys(groups) as (keyof typeof groups)[];
const lists = "jm_shared_lists_v1";
const stats = ["jm_read_stats_v1","jm_read_stats_seen_v1"];
const data = (key:string) => readJsonStorage<Record<string,unknown>>(key) ?? {};
function snapshot() {
  const uid = readerUid();
  return {
    version: 2, uid, createdAt:Date.now(), progress: getAllReadProgress().map(row=>({...row,coverUrl:row.coverUrl || getImgBase()+"/media/albums/"+row.aid+"_3x4.jpg"})),
    sharedBooklists: readJsonStorage<SharedBooklist[]>(lists) ?? [],
    ...Object.fromEntries(fields.map(k => [k, { [uid]: data(groups[k][0])[uid] ?? [] }])),
    stats: Object.fromEntries(stats.map(k => [k,data(accountKey(k))])),
    preferences: Object.fromEntries(preferences.map(k => [k, localStorage.getItem(k)])),
  };
}
export type Preview = Partial<Omit<ReturnType<typeof snapshot>,"progress">> & {progress?:ReadProgress[];thumbnails?:Record<string,string>} & Partial<Record<typeof fields[number],Record<string,unknown[]>>>;
function validate(json?: string | null, legacy?: ReadProgress[] | null): Preview {
  const input = json ? JSON.parse(json) : {version:1};
  if (!input || ![1,2].includes(input.version)) throw Error("备份格式或版本不支持");
  if (legacy) input.progress = legacy;
  if (input.progress !== undefined && (!Array.isArray(input.progress) || input.progress.some((p:ReadProgress) =>
    !p || typeof p.aid !== "string" || !/^\d+$/.test(p.aid) || !Number.isSafeInteger(p.updatedAt) ||
    (p.pageIndex != null && (!Number.isSafeInteger(p.pageIndex) || p.pageIndex < 1)) ||
    ["chapterId","chapterSort","chapterName","title","author","coverUrl"].some(k => p[k as keyof ReadProgress] != null && typeof p[k as keyof ReadProgress] !== "string")
  ))) throw Error("阅读进度损坏");
  if (!input.progress && !input.sharedBooklists && !input.preferences && !input.stats && !fields.some(k => input[k])) throw Error("没有可导入的数据");
  if (input.sharedBooklists !== undefined && !Array.isArray(input.sharedBooklists)) throw Error("书单格式错误");
  for (const k of fields) if (input[k] && !Object.values(input[k]).every(Array.isArray)) throw Error("偏好格式错误");
  if (input.version === 2 && (input.uid !== readerUid())) throw Error("请切换到备份所属账号再导入");
  if (input.progress) {
    input.progress=Object.values(indexProgress(input.progress)).sort((a,b)=>b.updatedAt-a.updatedAt);
    for(const row of input.progress) row.coverUrl=getImgBase()+"/media/albums/"+row.aid+"_3x4.jpg";
  }
  if (input.sharedBooklists?.some((list:SharedBooklist)=>!list || typeof list.name!=="string" || typeof list.id!=="string" || !Array.isArray(list.albums))) throw Error("书单格式错误");
  for(const field of fields) {
    const items=input[field]?.[readerUid()];
    if (items?.some((item:any)=>field==="followedAuthors" ? typeof item?.name!=="string" : typeof item!=="string")) throw Error("作者或标签格式错误");
  }
  return input;
}
function restoreLocal(p:Preview, overwrite:boolean) {
  const uid = readerUid();
  for (const field of fields) {
    const [key,apply] = groups[field];
    const items = p[field]?.[uid];
    if (!items) continue;
    if (overwrite) {
      const replaced = new Set(items.map(item=>normalizeAuthorKey(String((item as {name?:string}).name??""))));
      const retained = field==="followedAuthors" ? getFollowedAuthors(uid).filter(a=>!replaced.has(normalizeAuthorKey(a.name))) : [];
      localStorage.setItem(key, JSON.stringify({...data(key), [uid]:retained}));
    }
    if (!apply({[uid]:items})) throw Error("无法恢复关注或标签");
  }
  if (p.sharedBooklists) {
    if (overwrite) {
      const replaced = new Set(p.sharedBooklists.map(l=>l.id));
      localStorage.setItem(lists, JSON.stringify(getSharedBooklists().filter(l=>!replaced.has(l.id))));
    }
    if (!importSharedBooklistsBackup(p.sharedBooklists)) throw Error("书单无效或空间不足");
  }
  for (const name of stats) {
    const incoming = p.stats?.[name];
    if (!incoming) continue;
    const key=accountKey(name);
    const merged = overwrite ? {} as Record<string,unknown> : data(key);
    for (const [day,row] of Object.entries(incoming)) {
      if (!/^\d{4}-\d\d-\d\d/.test(day)) throw Error("统计数据损坏");
      if (name === stats[0]) {
        const duration = (r:unknown) => Number((r as {ms?:number})?.ms ?? 0);
        if (!row || typeof row !== "object" || !Number.isFinite(duration(row))) throw Error("统计格式错误");
        if (duration(merged[day]) > duration(row)) continue;
      }
      merged[day] = row;
    }
    localStorage.setItem(key, JSON.stringify(merged));
  }
  for (const key of preferences) {
    if (!p.preferences || !Object.hasOwnProperty.call(p.preferences,key)) continue;
    const value = p.preferences[key];
    if (!overwrite && localStorage.getItem(key) !== null) continue;
    if (typeof value === "string") localStorage.setItem(key,value);
    else if (value === null && overwrite) localStorage.removeItem(key);
  }
}

async function restore(p:Preview, overwrite:boolean) {
  if (p.uid && readerUid()!==p.uid) throw Error("请切换到备份所属账号再导入");
  const before = getAllReadProgress();
  const keys = [...preferences, ...stats.map(k=>accountKey(k)), ...fields.map(k=>groups[k][0]), lists, accountKey("jm_read_progress_v2")];
  const backup = keys.map(k => [k,localStorage.getItem(k)] as const);
  let wrote = false;
  try {
    restoreLocal(p, overwrite);
    if (p.progress) {
      const ids = new Set(p.progress.map(r=>r.aid));
      const rows = Object.values(indexProgress([...(overwrite ? before.filter(old=>!ids.has(old.aid)) : before), ...p.progress]));
      localStorage.setItem(accountKey("jm_read_progress_v2"), JSON.stringify(indexProgress(rows)));
      wrote = true;
      await replaceProgress(rows);
    }
  } catch (err) {
    for (const [k] of backup) localStorage.removeItem(k);
    for (const [k,v] of backup) if (v !== null) localStorage.setItem(k,v);
    if (wrote) await replaceProgress(before);
    throw err;
  }
}

const button = "rounded-pill border border-zinc-300 px-3 py-2 text-xs disabled:opacity-50";
export default function BackupPanel() {
  const [busy,setBusy] = useState(false);
  const [preview,setPreview] = useState<Preview|null>(null);
  const [message,setMessage] = useState("");
  async function run(action:()=>Promise<void>) {
    if (busy) return;
    setBusy(true); setMessage("");
    try { await action(); } catch (e) { setMessage(String(e)); } finally { setBusy(false); }
  }
  async function save(selected?:Preview) {
    const extraJson = JSON.stringify(selected ? {...selected,uid:readerUid(),createdAt:Date.now(),version:2} : snapshot());
    const {path} = await invoke<{path:string}>("api_read_progress_export",{extraJson});
    const saved = await pickBackup(path);
    setMessage(!saved ? "已取消保存" : saved==="ok" ? "备份已保存" : "已导出到 " + saved);
  }
  async function open() {
    setPreview(null);
    const path = await pickBackup();
    if (!path) return;
    try {
      const result = await invoke<{extraJson?:string; legacyProgress?:ReadProgress[]}>("api_read_progress_import",{path});
      setPreview(validate(result.extraJson,result.legacyProgress));
    } finally { shellBridge()?.releaseImport?.(); }
  }
  return <div className="space-y-3 border-t border-zinc-200 p-4 text-xs leading-5 text-zinc-600">
    <p>手动备份当前账号的进度、统计、关注、推荐偏好，以及本机书单和外观阅读设置。请妥善保管 ZIP。新版备份需使用同一账号恢复。</p>
    <div className="flex flex-wrap gap-2">
      <button className={button} disabled={busy} onClick={()=>void run(save)}>导出 ZIP</button>
      <button className={button} disabled={busy} onClick={()=>void run(open)}>选择备份</button>
    </div>
    {preview && <BackupPreview preview={preview} busy={busy} message={message}
      close={()=>{setPreview(null);setMessage("")}}
      save={p=>void run(()=>save(p))}
      apply={(p,overwrite)=>void run(async()=>{await restore(p,overwrite);window.location.reload();})}/>}
    <div className="flex flex-wrap gap-2 border-t border-zinc-200 pt-3">
      <button className={button} disabled={busy} onClick={()=>{
        if (!window.confirm("清除当前账号的本地搜索记录、阅读进度和统计？云端记录与缓存不受影响。")) return;
        void run(async()=>{
          await replaceProgress([]);
          for(const key of ["jm_search_history","jm_search_state_v1",...stats]) localStorage.removeItem(accountKey(key));
          localStorage.removeItem("jm_search_prefill");
          window.location.reload();
        });
      }}>清除本地搜索和阅读记录</button>
      <button className={button} disabled={busy} onClick={()=>{
        if (!window.confirm("清除已保存的登录信息并关闭自动登录？")) return;
        storePassword(""); localStorage.removeItem("jm_login_username");
        localStorage.setItem("jm_auto_login","0"); localStorage.setItem("jm_save_password","0");
        setMessage("已移除保存的账号和密码");
      }}>忘记账号和密码</button>
    </div>
    {!preview && (busy||message) && <p role="status" className="break-all">{busy?"处理中…":message}</p>}
  </div>;
}
