import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router-dom";
import { RefreshCw, X, CheckCheck, Trash2 } from "lucide-react";
import CoverImage from "../components/CoverImage";
import ConfirmDialog from "../components/ConfirmDialog";
import { getImgBase } from "../config/endpoints";
import { retryAfterAuthRefresh, requestErrorText } from "../auth/errors";
import { invoke } from "@tauri-apps/api/core";
import { isAccountSession, loadSession } from "../auth/session";
import { readJsonStorage, writeJsonStorage } from "../utils/storage";
import { createSearchAdapter } from "../sources/searchAdapter";
import { parseAlbumPage } from "../hooks/useAlbumFeed";
import { normalizeChapters, createReadingWorkFromChapters } from "../reading/navigation";
import { getReadProgress } from "../reading/progress";
import { getFollowedAuthors, normalizeAuthorKey } from "./followedAuthors";

type Notice = { aid:string; title:string; lastTitle?:string; author?:string; chapters:string[]; at:number; unread:number };
type State = {
  checked:number; pageSize?:number; authorOffset:number; page:number; offset:number;
  latest:Record<string,string[]>; notices:Notice[];
};
const event = "jm:updates";
const storageKey = (uid:string) => "jm_updates_v1:" + uid;
function read(uid:string):State {
  return readJsonStorage<State>(storageKey(uid)) ?? {checked:0,authorOffset:0,page:1,offset:0,latest:{},notices:[]};
}
function save(uid:string,state:State) {
  state.notices = state.notices.slice(0,300);
  if (!writeJsonStorage(storageKey(uid),state)) return;
  revision++;
  window.dispatchEvent(new Event(event));
}
let revision = 0;
function subscribe(fn:()=>void) {
  window.addEventListener(event,fn);
  return ()=>window.removeEventListener(event,fn);
}
export function useUnread(uid:string,aid?:string) {
  return useSyncExternalStore(subscribe,()=>read(uid).notices.reduce((n,item)=>
    n + (!aid || (item.aid===aid && !item.author) ? item.unread : 0),0));
}
export function markRead(uid:string,aid?:string,chapter?:string) {
  const state=read(uid);
  let changed=false;
  for(const row of state.notices) {
    if(!row.unread || (aid && row.aid!==aid)) continue;
    if (aid && !chapter && !row.author) continue;
    if (chapter && !row.author) {
      if (!row.chapters.includes(chapter)) continue;
      row.chapters = row.chapters.filter(id=>id!==chapter);
      row.unread = row.chapters.length;
    } else {
      row.unread=0;
      row.chapters=[];
    }
    changed=true;
  }
  if (changed) save(uid,state);
}
const search=createSearchAdapter();
function observe(uid:string,key:string,ids:string[],make:(id:string)=>Notice) {
  const state=read(uid);
  const old = state.latest[key];
  if (old?.length && ids.length) {
    const newly = ids.filter(id=>!old.includes(id));
    if (key.startsWith("author:")) {
      for(const id of newly.reverse()) {
        if (old[0] && ids.indexOf(old[0]) >= 0 && ids.indexOf(id) > ids.indexOf(old[0])) continue;
        if (!state.notices.some(n=>n.aid===id && n.author)) state.notices.unshift(make(id));
      }
    } else if (newly.length) {
      const row=make(newly[0]);
      const prior=state.notices.find(n=>!n.author && n.aid===row.aid);
      row.chapters=[...new Set([...(prior?.chapters ?? []),...newly])].filter(id=>ids.includes(id));
      row.unread=row.chapters.length;
      state.notices=[row,...state.notices.filter(n=>n!==prior)];
    }
  }
  if(ids.length) state.latest[key]=ids;
  save(uid,state);
}

type Refresh = ()=>Promise<boolean>;
function current(uid:string) {
  const session=loadSession();
  if (!session || String(session.user.uid)!==uid) throw Error("账号已切换");
  return session;
}

function albumChapters(uid:string,id:string,refresh:Refresh) {
  return retryAfterAuthRefresh(async()=>{
    const album = await invoke<{series?:unknown}>("api_album",{id,cookies:current(uid).cookies});
    return normalizeChapters(album.series);
  },refresh);
}

// A visit processes four authors and six favorites. A manual scan starts at the first page.
async function check(uid:string,signal:AbortSignal,full:boolean,refresh:Refresh,progress:(text:string)=>void) {
  const session=current(uid);
  const authors=getFollowedAuthors(uid);
  const state=read(uid);
  const active=()=>!signal.aborted && String(loadSession()?.user.uid)===uid;
  let checked=0,failed=0;
  const wait=()=>new Promise(resolve=>setTimeout(resolve,350));
  let index=full?0:state.authorOffset;
  for(let i=0;i<(full?authors.length:Math.min(4,authors.length)) && active();i++) {
    const author=authors[index++ % authors.length].name;
    progress("作者 "+(i+1)+" / "+authors.length);
    try {
      const result=await retryAfterAuthRefresh(()=>search.fetchPage({query:author,sort:"mr",page:1,cookies:current(uid).cookies}),refresh);
      if (!active()) return;
      const matches=result.list.filter(item=>search.itemAuthor(item).split(/[,，、]/).some(name=>normalizeAuthorKey(name)===normalizeAuthorKey(author)));
      const items=new Map(matches.map(item=>[search.itemId(item),search.itemTitle(item)]));
      observe(uid,"author:"+normalizeAuthorKey(author),[...items.keys()].filter(Boolean),
        aid=>({aid,title:items.get(aid)||"JM"+aid,author,at:Date.now(),unread:1,chapters:[]}));
      checked++;
    } catch { failed++; }
    await wait();
  }
  let page=full?1:state.page, offset=full?0:state.offset, pageSize=state.pageSize??0;
  const seen=new Set<string>();
  let remaining=full?Infinity:6;
  if(isAccountSession(session)) {
    while(active() && remaining>0) {
      try {
        const result=parseAlbumPage(await retryAfterAuthRefresh(()=>invoke("api_favorites",{
          page:String(page),sort:"mp",folderId:"0",cookies:current(uid).cookies
        }),refresh),"收藏");
        if(!active()) return;
        const signature=result.items.map(item=>item.aid).join(",");
        if(!result.count || seen.has(signature)) {page=1;offset=0;break;}
        seen.add(signature);
        if(page===1) pageSize=result.count;
        for(const item of result.items.slice(offset,offset+remaining)) {
          if(!active()) return;
          progress("收藏 "+((page-1)*pageSize+offset+1)+" / "+(result.total??"…"));
          try {
            const series=await albumChapters(uid,item.aid,refresh);
            if(!active()) return;
            const ids=series.map(c=>String(c.id));
            const key="fav:"+item.aid;
            const history=getReadProgress("jm",item.aid)?.chapterId;
            const initial=read(uid);
            if(history && ids.includes(history) && !initial.latest[key]) {
              initial.latest[key]=ids.slice(0,ids.indexOf(history)+1);
              save(uid,initial);
            }
            const last=series[series.length-1];
            observe(uid,key,ids,()=>({aid:item.aid,title:item.title,
              lastTitle:last?.name || "第 "+last?.sort+" 话",at:Date.now(),unread:0,chapters:[]}));
            checked++;
          } catch {failed++;}
          offset++;
          remaining--;
          await wait();
        }
        if(offset>=result.items.length) {
          offset=0;
          if(result.total!=null && (page-1)*pageSize+result.count>=result.total) {page=1;break;}
          page++;
        }
        if(!full) break;
      } catch {failed++;break;}
    }
  }
  if(!active()) return;
  save(uid,{...read(uid),checked:Date.now(),authorOffset:index,page,offset,pageSize});
  progress("已检查 "+checked+" 项"+(failed?" · "+failed+" 项失败，请重试":""));
}

function dateLabel(time:number) {
  const now=new Date(), date=new Date(time);
  const today=now.toDateString();
  now.setDate(now.getDate()-1);
  if(today===date.toDateString()) return "今天";
  return now.toDateString()===date.toDateString()?"昨天":date.toLocaleDateString();
}

export default function Updates({uid,open,visible,refreshAuth}:{
  uid:string;open:(aid:string)=>void;visible:boolean;refreshAuth:Refresh
}) {
  const navigate=useNavigate();
  useSyncExternalStore(subscribe,()=>revision);
  const [filter,setFilter]=useState(0);
  const [busy,setBusy]=useState(false);
  const [summary,setSummary]=useState("");
  const [clear,setClear]=useState(false);
  const request=useRef<AbortController|null>(null);
  const refresh=async(full:boolean)=>{
    if(request.current) return;
    const controller=new AbortController();
    request.current=controller;
    setBusy(true);
    setSummary("正在检查…");
    try {
      await check(uid,controller.signal,full,refreshAuth,setSummary);
    } catch(e) {setSummary(requestErrorText(e));}
    finally {
      if(request.current===controller) {
        request.current=null;
        setBusy(false);
        if(controller.signal.aborted) setSummary("检查已停止");
      }
    }
  };
  useEffect(()=>{
    if(Date.now()-read(uid).checked>15*60*1000) void refresh(false);
    return ()=>{request.current?.abort();request.current=null;};
  },[uid]);
  async function readNext(row:Notice) {
    try {
      const chapters=await albumChapters(uid,row.aid,refreshAuth);
      const chapter=chapters.find(c=>row.chapters.includes(String(c.id)));
      if(!chapter) {open(row.aid);return;}
      const name=chapter.name || "第 "+chapter.sort+" 话";
      navigate("/reading/"+row.aid+"/"+chapter.id,{state:{
        chapters,work:createReadingWorkFromChapters(row.aid,chapters,"jm"),
        chapterTitle:name,returnTo:{path:"/home/following?tab=updates",historyBack:true},homeSub:"following"
      }});
    } catch(e) {setSummary(requestErrorText(e));}
  }
  if (!visible) return null;
  const state=read(uid);
  const notices =state.notices.filter(item=>filter===0 || (filter===1?item.author:filter===2?!item.author:item.unread));
  return <section className="space-y-3 text-xs">
    <div className="flex flex-wrap gap-2">
      {["全部","作者新作","收藏更新","未读"].map((title,i)=><button key={title} aria-pressed={filter===i}
        onClick={()=>setFilter(i)} className={"h-8 rounded-full px-3 "+(filter===i?"bg-accent text-accent-fg":"bg-zinc-100 text-zinc-600")}>{title}</button>)}
    </div>
    <div className="flex flex-wrap items-center gap-3 text-zinc-500">
      <span className="mr-auto">{state.checked?"上次检查 "+new Date(state.checked).toLocaleString():"首次检查将建立更新记录"}</span>
      <button className="inline-flex h-8 items-center gap-1 text-accent" onClick={()=>busy?request.current?.abort():void refresh(true)}>
        <RefreshCw className={"h-3.5 w-3.5 "+(busy?"animate-spin":"")}/>{busy?"停止":"完整刷新"}
      </button>
      <button disabled={!state.notices.some(n=>n.unread)} className="flex h-8 items-center gap-1 disabled:opacity-40" onClick={()=>markRead(uid)}><CheckCheck className="h-4 w-4"/>全部标为已读</button>
      <button disabled={!state.notices.length} onClick={()=>setClear(true)} className="grid h-8 w-8 place-items-center disabled:opacity-40" aria-label="清空更新记录"><Trash2 className="h-4 w-4"/></button>
    </div>
    {summary && <p role="status" className="text-zinc-500">{summary}</p>}
    {!notices.length && <div className="py-12 text-center text-sm text-zinc-500">{busy?"正在检查更新…":filter===3?"暂无未读更新":"暂无更新"}</div>}
    {notices.map((row,i)=><div key={(row.author||"fav")+row.aid}>
      {(!i || dateLabel(row.at)!==dateLabel(notices[i-1].at)) && <h3 className="mb-2 text-sm font-semibold">{dateLabel(row.at)}</h3>}
      <div className="flex gap-3 rounded-xl border border-zinc-200 bg-surface p-3">
        <button className="relative h-24 w-[72px] shrink-0 overflow-hidden rounded-lg" onClick={()=>open(row.aid)}>
          <CoverImage src={getImgBase()+"/media/albums/"+row.aid+"_3x4.jpg"} alt={row.title} className="h-full w-full object-cover"/>
        </button>
        <div className="flex min-w-0 flex-1 flex-col justify-between gap-1">
          <div className="flex items-start gap-2">
            <button className="line-clamp-2 flex-1 text-left text-sm font-medium" onClick={()=>{markRead(uid,row.aid);open(row.aid);}}>{row.title}</button>
            <button aria-label="移除这条更新" className="grid h-7 w-7 place-items-center text-zinc-400" onClick={()=>save(uid,{...state,notices:state.notices.filter(n=>n!==row)})}><X className="h-4 w-4"/></button>
          </div>
          <p className="truncate text-zinc-500">{row.author?row.author+" · 新作":row.lastTitle?"更新至 "+row.lastTitle:"收藏 · 新章节"} · {new Date(row.at).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"})}</p>
          <div className="flex items-center justify-between">
            <span className={row.unread?"font-medium text-accent":"text-zinc-400"}>{row.unread?row.unread+" 未读":"已读"}</span>
            {row.chapters.length>0 && <button className="h-8 rounded-full bg-accent px-3 text-accent-fg" onClick={()=>void readNext(row)}>阅读新章节</button>}
          </div>
        </div>
      </div>
    </div>)}
    <ConfirmDialog open={clear} title="清空更新记录？" description="关注、收藏和阅读进度都会保留。" confirmLabel="清空" danger
      onCancel={()=>setClear(false)} onConfirm={()=>{save(uid,{...read(uid),notices:[]});setClear(false)}}/>
  </section>;
}
