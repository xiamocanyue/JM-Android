import CoverImage from "../components/CoverImage";
import { getImgBase } from "../config/endpoints";
import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { loadSession } from "../auth/session";
import { readJsonStorage, writeJsonStorage } from "../utils/storage";
import { buildJmImages } from "../sources/readingAdapter";
import type { DetailAlbum } from "../sources/detailAdapter";
import { refreshCachedAlbums } from "./cachedAlbums";

type Job = {
  uid: string; aid: string; title: string; ids: string[]; verifyOnly?: boolean;
  state: "排队中" | "下载中" | "已暂停" | "有缺页" | "已完成";
  done: number; total: number; failed: number; bytes: number; error?: string;
};
const key = "jm_downloads_v1";
const saved = readJsonStorage<Job[]>(key);
let jobs: Job[] = Array.isArray(saved) ? saved.filter(j => j && Array.isArray(j.ids)).map(j =>
  j.state === "下载中" || j.state === "排队中" ? { ...j, state: "已暂停" } : j) : [];
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export function useDownloads(uid: string) {
  return useSyncExternalStore(subscribe, () => jobs).filter(job => job.uid === uid);
}
let active: { job: Job; key: string; stopped: boolean; finished: Promise<void> } | null = null;
function publish() {
  jobs = [...jobs];
  writeJsonStorage(key, jobs);
  listeners.forEach(fn => fn());
}
export function pauseDownloads() {
  for (const job of jobs) {
    if (job.state === "排队中" || job.state === "下载中") job.state = "已暂停";
  }
  if (active) {
    active.stopped = true;
    void invoke("api_read_cancel", { readKey: active.key }).catch(() => {});
  }
  publish();
}
function stop(job: Job, remove = false) {
  if (active?.job === job) {
    active.stopped = true;
    void invoke("api_read_cancel", { readKey: active.key }).catch(() => {});
  }
  if (remove) jobs = jobs.filter(j => j !== job);
  else job.state = "已暂停";
  publish();
}
export async function forgetDownload(aid?: string) {
  const pending = active && (!aid || active.job.aid === aid) ? active.finished : null;
  for (const j of jobs) if (!aid || j.aid === aid) stop(j, true);
  if (pending) await pending;
}
export function enqueue(uid: string, aid: string, album: Pick<DetailAlbum, "name">, ids: string[], verifyOnly = false) {
  const old = jobs.find(j => j.uid === uid && j.aid === aid);
  if (old) stop(old, true);
  jobs.push({ uid, aid, ids, verifyOnly, title: album.name || aid, state: "排队中", total: 0, failed: 0, done: 0, bytes: 0 });
  publish();
  void pump();
}

type Page = { url: string; num: number };
async function pump() {
  if (active) return;
  const job = jobs.find(j => j.state === "排队中");
  if (!job) return;
  let finish!: () => void;
  const finished = new Promise<void>(resolve=>{ finish=resolve; });
  const run = { job, finished, key: "download-" + Date.now() + "-" + Math.random(), stopped: false };
  active = run;
  const { aid } = job;
  Object.assign(job, { state: "下载中", error: "", done: 0, total: 0, failed: 0 });
  publish();
  const cookies = () => {
    const session = loadSession();
    if (!session || String(session.user.uid) !== job.uid) throw Error("账号已切换");
    return session.cookies;
  };
  try {
    if (job.verifyOnly) {
      const meta = await invoke<{chapters?:Record<string,{chapter:unknown;segmentNums:number[]}>}>("api_read_offline_cache_get",{aid});
      const pages:Page[]=[];
      let missing = 0;
      for (const id of job.ids) {
        const row=meta?.chapters?.[id];
        const images=row ? buildJmImages(row.chapter,id) : [];
        if (!row || !images.length || row.segmentNums?.length !== images.length) {missing++;continue;}
        images.forEach((image,i)=>pages.push({url:image.url,num:row.segmentNums[i]}));
      }
      if (run.stopped) return;
      const sizes = await invoke<number[]>("api_read_cache_verify",{aid,pages});
      if (run.stopped) return;
      job.done=sizes.filter(Boolean).length;
      job.total=pages.length;
      job.failed=job.total-job.done;
      job.bytes=sizes.reduce((a,b)=>a+b,0);
      job.state=missing || job.failed ? "有缺页" : "已完成";
      job.error=missing ? missing+" 话缺少章节信息，可联网补齐" : "";
      return;
    }
    const album = await invoke<DetailAlbum>("api_album", { id: aid, cookies: cookies() });
    if (run.stopped) return;
    await invoke("api_read_offline_cache_upsert_album", { aid, album });
    const pages: Page[] = [];
    for (const chapterId of job.ids) {
      if (run.stopped) return;
      const [chapter, scrambleId] = await Promise.all([
        invoke("api_chapter", { id: chapterId, cookies: cookies() }),
        invoke<number>("api_chapter_scramble_id", { id: chapterId }).catch(() => 220980),
      ]);
      if (run.stopped) return;
      const images = buildJmImages(chapter, chapterId);
      if (!images.length) throw Error("章节 " + chapterId + " 没有返回图片");
      const segmentNums = await invoke<number[]>("api_segmentation_nums", {
        epsId: chapterId, scrambleId, pictureNames: images.map(item => item.pictureName),
      });
      if (segmentNums.length !== images.length) throw Error("图片参数不完整");
      if (run.stopped) return;
      await invoke("api_read_offline_cache_upsert_chapter", { aid, chapterId, chapter, scrambleId, segmentNums });
      images.forEach((item, i) => pages.push({ url: item.url, num: segmentNums[i] }));
    }
    if (run.stopped) return;
    job.total = pages.length;
    // Check disk on every resume. A page that was evicted also needs fetching.
    const check = () => invoke<number[]>("api_read_cache_verify", { aid, pages });
    const sizes = await check();
    job.done = sizes.filter(Boolean).length;
    job.bytes = sizes.reduce((a,b) => a+b, 0);
    publish();
    for (let i = 0; i < pages.length; i++) {
      if (run.stopped) return;
      if (sizes[i]) continue;
      try {
        await invoke("api_image_descramble_file", { aid, ...pages[i], readKey: run.key });
        job.done++;
      } catch (e) {
        if (run.stopped) return;
        job.error = String(e);
        job.failed++;
      }
      publish();
    }
    const final = await check();
    if (run.stopped) return;
    job.bytes = final.reduce((a,b) => a+b, 0);
    job.done = final.filter(Boolean).length;
    job.failed = job.total - job.done;
    job.state = job.failed ? "有缺页" : "已完成";
  } catch (e) {
    if (!run.stopped) { job.error = String(e); job.state = "有缺页"; }
  } finally {
    finish();
    active = null;
    publish();
    void refreshCachedAlbums();
    window.dispatchEvent(new Event("jm:downloads"));
    void pump();
  }
}

export default function DownloadQueue({uid, problems, onRemove, onOpen}: {
  uid:string; problems:boolean; onRemove:(aid:string,title:string,bytes:number)=>void; onOpen:(aid:string)=>void;
}) {
  const items = useDownloads(uid).filter(j=>!problems || j.state==="有缺页");
  if (!items.length) return <p className="py-12 text-center text-sm text-zinc-500">{problems?"暂无异常任务":"暂无下载任务"}</p>;
  return <section className="rounded-xl border border-zinc-200 bg-surface p-3 text-sm">
    <h2 className="font-semibold">下载任务 · {items.length}</h2>
    {items.map(job => {
      const busy = job.state === "下载中" || job.state === "排队中";
      return <div key={job.aid} className="mt-2 border-t border-zinc-200 pt-2">
        <button className="flex w-full items-center gap-3 text-left" onClick={()=>onOpen(job.aid)}>
          <CoverImage src={getImgBase()+"/media/albums/"+job.aid+"_3x4.jpg"} className="h-16 w-12 flex-none rounded-md object-cover"/>
          <span className="line-clamp-2">{job.title}</span>
        </button>
        <progress className="w-full accent-accent" max={job.total || 1} value={job.done}/>
        <div className="text-xs text-zinc-500">{job.state} · {job.done}/{job.total} 页 · {(job.bytes/1048576).toFixed(1)} MB{job.failed ? " · 缺 " + job.failed + " 页" : ""}</div>
        {job.error && <p className="break-words text-xs text-red-600">{job.error}</p>}
        <div className="flex flex-wrap items-center gap-4 text-xs text-accent">
          {busy ? <button className="h-9" onClick={() => stop(job)}>暂停</button> :
            <button className="h-9" onClick={() => { if(job.state!=="已暂停") job.verifyOnly=false; job.state = "排队中"; publish(); void pump(); }}>
              {job.state === "已完成" ? "检查并补齐" : job.state === "有缺页" ? "重试缺页" : "继续"}
            </button>}
          <button onClick={() => stop(job,true)}>{job.state === "已完成" ? "移除任务" : "取消任务"}</button>
          <button className="ml-auto h-9 text-red-600" onClick={()=>onRemove(job.aid,job.title,job.bytes)}>删除本地文件</button>
        </div>
      </div>;
    })}
    <p className="text-xs text-zinc-500">显示上次校验结果。取消任务保留已有缓存，重启后可手动继续。</p>
  </section>;
}
