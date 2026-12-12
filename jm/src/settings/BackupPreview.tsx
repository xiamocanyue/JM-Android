import {useEffect, useMemo, useState} from "react";
import {invoke} from "@tauri-apps/api/core";
import {ChevronLeft, ChevronRight, X} from "lucide-react";
import Modal from "../components/Modal";
import CoverImage from "../components/CoverImage";
import {getAllReadProgress,type ReadProgress} from "../reading/progress";
import {readerUid} from "../reading/account";
import {registerBackHandler} from "../platform/shell";
import {loadSession} from "../auth/session";
import type {Preview} from "./BackupPanel";

type Props = {
  preview:Preview; busy:boolean; message:string; close:()=>void;
  save:(p:Preview)=>void; apply:(p:Preview,overwrite:boolean)=>void;
};
const groups = ["阅读记录","关注作者","书单","其他数据"];
const filters = ["全部","本地没有","备份较新","本地较新","相同进度"];
const button="min-h-9 rounded-full border border-zinc-300 px-3 text-xs disabled:opacity-40";
const primary="min-h-10 flex-1 rounded-full bg-accent px-3 text-sm font-medium text-accent-fg disabled:opacity-40";
function compare(row:ReadProgress, local?:ReadProgress) {
  if(!local) return 1;
  if(row.chapterId===local.chapterId && row.pageIndex===local.pageIndex) return 4;
  return row.updatedAt>local.updatedAt ? 2 : 3;
}
function progress(row:ReadProgress) {
  const chapter=row.chapterName || (row.chapterSort?"第 "+row.chapterSort+" 话":row.chapterId?"章节 "+row.chapterId:"");
  return [chapter,row.pageIndex?"第 "+row.pageIndex+" 页":"",new Date(row.updatedAt).toLocaleDateString()].filter(Boolean).join(" · ");
}

export default function BackupPreview({preview:p,busy,message,close,save,apply}:Props) {
  const uid=readerUid();
  const local=useMemo(()=>new Map(getAllReadProgress().map(row=>[row.aid,row])),[]);
  const [rows,setRows]=useState(()=>p.progress??[]);
  const [selected,setSelected]=useState(()=>new Set(rows.map(r=>r.aid)));
  const [tab,setTab]=useState(rows.length?0:p.followedAuthors?.[uid]?.length?1:p.sharedBooklists?.length?2:3);
  const [filter,setFilter]=useState(0);
  const [query,setQuery]=useState("");
  const [sort,setSort]=useState("time");
  const [limit,setLimit]=useState(40);
  const [detail,setDetail]=useState<ReadProgress>();
  const [info,setInfo]=useState("");
  const [confirm,setConfirm]=useState<"remove"|"overwrite"|null>(null);
  const [authors,setAuthors]=useState((p.followedAuthors?.[uid]??[]) as {name:string}[]);
  const [lists,setLists]=useState(p.sharedBooklists??[]);
  const [excluded,setExcluded]=useState(new Set<string>());
  const [other,setOther]=useState({stats:!!p.stats,preferences:!!p.preferences,
    priorityRecommendTags:!!p.priorityRecommendTags?.[uid],mutedRecommendTags:!!p.mutedRecommendTags?.[uid]});
  const otherLabels = {stats:"阅读统计",preferences:"外观与阅读设置",priorityRecommendTags:"优先推荐标签",mutedRecommendTags:"屏蔽标签"};
  const others=Object.keys(other) as (keyof typeof other)[];
  const [titles,setTitles]=useState<Record<string,string>>({});
  function name(row:ReadProgress) {return titles[row.aid] || row.title || local.get(row.aid)?.title || "JM"+row.aid;}
  function cover(row:ReadProgress) {
    const thumb=p.thumbnails?.[row.aid];
    return typeof thumb==="string" && thumb.length<40000 && /^[A-Za-z0-9+/]+=*$/.test(thumb)
      ? "data:image/jpeg;base64,"+thumb : row.coverUrl;
  }
  const matches=useMemo(()=>{
    const keyword=query.trim().toLowerCase();
    const result=rows.filter(row=>(!filter || compare(row,local.get(row.aid))===filter) &&
      (!keyword || (name(row)+" "+(row.author||"")+" JM"+row.aid).toLowerCase().includes(keyword)));
    if(sort==="title") result.sort((a,b)=>name(a).localeCompare(name(b)));
    else if(sort==="old") result.reverse();
    return result;
  },[query,filter,rows,sort,titles,local]);
  useEffect(()=>{setLimit(40)},[filter,query,sort]);
  useEffect(()=>{
    let cancel=false;
    async function fillTitles() {
      const found:Record<string,string>={};
      for(const row of rows) {
        if(cancel) return;
        if(row.title && !/^(AID|JM)\s*\d+$/i.test(row.title)) continue;
        try {
          const meta=await invoke<{album?:{name:string}}>("api_read_offline_cache_get",{aid:row.aid});
          if(meta?.album?.name) found[row.aid]=meta.album.name;
        } catch { /* A backup can come from a different installation. */ }
      }
      if(!cancel) setTitles(prev=>({...found,...prev}));
    }
    void fillTitles();
    return ()=>{cancel=true};
  },[rows,local]);
  useEffect(()=>{
    if(!detail) return;
    let cancel=false;
    setInfo("正在查询作品信息…");
    invoke<{name?:string;author?:string|string[]}>("api_album",{id:detail.aid,cookies:loadSession()?.cookies??{}})
      .then(album=>{
        if(cancel) return;
        if(typeof album.name==="string" && album.name) setTitles(prev=>({...prev,[detail.aid]:album.name!}));
        setInfo(Array.isArray(album.author)?album.author.join("、"):String(album.author??""));
      }).catch(()=>{if(!cancel) setInfo("暂时无法联网，显示备份信息")});
    return ()=>{cancel=true};
  },[detail]);
  const back=()=>{
    if(busy) return;
    if(confirm) setConfirm(null);
    else if(detail) setDetail(undefined);
    else close();
  };
  useEffect(()=>registerBackHandler(()=>{back();return true}),[busy,confirm,detail,close]);
  const entries=tab===1?authors.map(a=>({id:"a:"+a.name,title:a.name})):
    lists.map(l=>({id:"l:"+l.id,title:l.name+" · "+l.albums.length+" 部"}));
  const ids=tab===0?matches.map(r=>r.aid):entries.map(r=>r.id);
  const on=(id:string)=>tab===0?selected.has(id):!excluded.has(id);
  function toggle(keys:string[],mode:"all"|"none"|"invert"="invert") {
    const next=new Set(tab===0?selected:excluded);
    for(const id of keys) {
      const checked=mode==="invert"?!on(id):mode==="all";
      if(checked===(tab===0)) next.add(id); else next.delete(id);
    }
    if(tab===0) setSelected(next); else setExcluded(next);
  }
  function remove() {
    if(tab===0) {
      setRows(rows.filter(row=>!selected.has(row.aid)));
      setSelected(new Set());
    } else if(tab===1) setAuthors(authors.filter(a=>!on("a:"+a.name)));
    else setLists(lists.filter(l=>!on("l:"+l.id)));
    setConfirm(null);
  }
  const selectedAuthors=authors.filter(a=>!excluded.has("a:"+a.name));
  const selectedLists=lists.filter(l=>!excluded.has("l:"+l.id));
  const settingsCount=Object.values(other).filter(Boolean).length;
  const empty=!selected.size && !selectedAuthors.length && !selectedLists.length && !settingsCount;
  const count=tab===0?selected.size:tab===1?selectedAuthors.length:selectedLists.length;
  function subset():Preview {
    const data:Preview={uid,version:2};
    if(selected.size) {
      data.progress=rows.filter(row=>selected.has(row.aid)).map(row=>({...row,title:titles[row.aid] || row.title || local.get(row.aid)?.title}));
      data.thumbnails=Object.fromEntries(Object.entries(p.thumbnails??{}).filter(([id])=>selected.has(id)));
    }
    if(selectedAuthors.length) data.followedAuthors={[uid]:selectedAuthors};
    if(selectedLists.length) data.sharedBooklists=selectedLists;
    if(other.stats) data.stats=p.stats;
    if(other.preferences) data.preferences=p.preferences;
    for(const field of ["priorityRecommendTags","mutedRecommendTags"] as const) {
      if(other[field]) data[field]={[uid]:p[field]?.[uid]??[]};
    }
    return data;
  }

  return <Modal label="备份恢复" className="inset-0 w-[calc(100%-1rem)] max-w-xl rounded-2xl bg-surface text-zinc-900" onClose={back}>
    <div className="flex max-h-[min(86dvh,calc(100dvh-var(--safe-area-top,0px)-var(--safe-area-bottom,0px)-2rem))] flex-col overflow-hidden text-sm">
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-200 p-3">
        <div><h2 className="text-base font-semibold">备份恢复</h2>
          <p className="text-xs text-zinc-500">导入预览 · {p.uid || "旧版备份"} · {rows.length} 条进度 {p.createdAt?" · "+new Date(p.createdAt).toLocaleString():""}</p></div>
        <button className="grid h-9 w-9 place-items-center" aria-label="关闭预览" onClick={back}><X className="h-5 w-5"/></button>
      </header>
      {detail ? <div className="space-y-3 overflow-auto p-4">
        <button className="flex h-9 items-center text-accent" onClick={back}><ChevronLeft className="h-4 w-4"/>返回预览</button>
        <CoverImage src={cover(detail)} alt={name(detail)} className="mx-auto aspect-[3/4] w-40 rounded-xl object-cover"/>
        <h3 className="text-center font-medium">{name(detail)}</h3>
        <p className="text-center text-xs text-zinc-500">JM{detail.aid} · {info}</p>
        <p>备份 · {progress(detail)}</p>
        <p>本地 · {local.has(detail.aid)?progress(local.get(detail.aid)!):"暂无记录"}</p>
      </div> : confirm ? <div className="space-y-4 p-4">
        <p>{confirm==="remove"?"从预览移除选中的 "+count+" 项？原始 ZIP 和手机上的数据都会保留。":"将用备份中的所选进度替换同一作品的本地进度。选中的统计、标签及设置按类别覆盖。未选作品保留。"}</p>
        <div className="flex gap-3"><button className={button} onClick={back}>取消</button>
          <button className={primary} disabled={busy} onClick={()=>{if(confirm==="remove") remove();else {setConfirm(null);apply(subset(),true)}}}>确认{confirm==="remove"?"移除":"覆盖"}</button></div>
      </div> : <>
        <div className="flex shrink-0 justify-around border-b border-zinc-200 text-xs">
          {groups.map((label,i)=><button key={label} className={"h-10 border-b-2 "+(tab===i?"border-accent font-semibold text-accent":"border-transparent text-zinc-500")} onClick={()=>setTab(i)}>{label} {[rows.length,authors.length,lists.length,""][i]}</button>)}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-3" key={tab}>
          {tab===0 && <div className="space-y-2 pt-3">
            <div className="flex items-center gap-2">
              <input aria-label="查找备份作品" placeholder="名称、作者或 JM 编号" className="h-9 min-w-0 flex-1 rounded-full border border-zinc-300 px-3" value={query} onChange={e=>setQuery(e.target.value)}/>
              <select aria-label="进度排序" className="h-9 rounded-lg bg-surface text-xs" value={sort} onChange={e=>setSort(e.target.value)}>
                <option value="time">最近阅读</option><option value="old">最早阅读</option><option value="title">按名称</option>
              </select>
            </div>
            <div className="flex gap-1 overflow-x-auto">{filters.map((label,i)=><button key={label} onClick={()=>setFilter(i)}
              className={"h-8 shrink-0 rounded-full px-2 text-xs "+(i===filter?"bg-accent text-accent-fg":"bg-zinc-100")}>{label}</button>)}</div>
          </div>}
          {tab!==3 ? <>
            <div className="flex flex-wrap items-center gap-3 text-xs text-accent">
              <button className="h-10" onClick={()=>toggle(ids,"all")}>全选</button>
              <button className="h-10" onClick={()=>toggle(ids,"none")}>取消选择</button>
              <button className="h-10" onClick={()=>toggle(ids)}>反选</button>
              <button className="ml-auto h-10 text-red-600 disabled:opacity-40" disabled={!count} onClick={()=>setConfirm("remove")}>移除所选 ({count})</button>
            </div>
            {!ids.length && <p className="py-8 text-center text-zinc-500">没有匹配的记录</p>}
            {tab===0 ? matches.slice(0,limit).map(row=><div key={row.aid} className="flex items-center gap-2 border-t border-zinc-200 py-2">
              <button className="flex min-w-0 flex-1 items-center gap-3 text-left" onClick={()=>setDetail(row)}>
                <CoverImage src={cover(row)} alt={name(row)} className="h-20 w-[60px] shrink-0 rounded-lg object-cover"/>
                <div className="min-w-0 flex-1 text-xs text-zinc-500">
                  <h3 className="line-clamp-2 text-sm font-medium text-zinc-900">{name(row)}</h3>
                  {row.author && <p className="truncate">{row.author}</p>}
                  <span>JM{row.aid} · </span><span className="text-accent">{filters[compare(row,local.get(row.aid))]}</span>
                  <p className="truncate">{progress(row)}</p>
                </div>
                <ChevronRight className="h-4 w-4 shrink-0 text-zinc-400"/>
              </button>
              <label className="grid h-12 w-9 place-items-center"><input aria-label={"恢复 "+name(row)} type="checkbox" className="h-5 w-5 accent-accent" checked={on(row.aid)} onChange={()=>toggle([row.aid])}/></label>
            </div>) : entries.map(row=><label key={row.id} className="flex items-center justify-between gap-2 border-t border-zinc-200 py-3">
              {row.title}<input className="h-5 w-5 accent-accent" type="checkbox" checked={on(row.id)} onChange={()=>toggle([row.id])}/>
            </label>)}
            {tab===0 && matches.length>limit && <button className={button} onClick={()=>setLimit(limit+40)}>加载更多</button>}
          </> : others.map(key=><label key={key} className="flex justify-between border-b border-zinc-200 py-4">
            {otherLabels[key]}<input type="checkbox" className="h-5 w-5 accent-accent" checked={other[key]}
              disabled={key==="preferences" || key==="stats" ? !p[key] : !p[key]?.[uid]}
              onChange={()=>setOther({...other,[key]:!other[key]})}/>
          </label>)}
        </div>
        <footer className="shrink-0 space-y-2 border-t border-zinc-200 bg-surface p-3 text-xs">
          <div className="flex items-center justify-between gap-1">
            <span>已选 {selected.size} 部 · {selectedAuthors.length} 位作者 · {selectedLists.length} 份书单 · {settingsCount} 类数据</span>
            <button className="shrink-0 text-accent" onClick={()=>{
              setSelected(new Set());setExcluded(new Set([...authors.map(a=>"a:"+a.name),...lists.map(l=>"l:"+l.id)]));
              setOther({stats:false,preferences:false,priorityRecommendTags:false,mutedRecommendTags:false});
            }}>全部取消</button>
          </div>
          <p role="status" className="break-all text-zinc-500">{busy?"处理中…":message || "合并保留较新进度。移除只影响预览，不修改原 ZIP。"}</p>
          <div className="flex items-center gap-2">
            <button disabled={empty||busy} className={button} onClick={()=>save(subset())}>另存 ZIP</button>
            <button disabled={empty||busy} className={button} onClick={()=>setConfirm("overwrite")}>覆盖恢复</button>
            <button disabled={empty||busy} className={primary} onClick={()=>apply(subset(),false)}>合并恢复</button>
          </div>
        </footer>
      </>}
    </div>
  </Modal>;
}
