import { useEffect, useRef, useState } from "react";
import { readJsonStorage, writeJsonStorage } from "../utils/storage";

type Controls = {
  speed: number; swipe: boolean; edge: number; reverse: boolean; lock: boolean;
  status: boolean; advance: boolean;
};
const key = "jm_reader_controls";
function load(): Controls {
  const v = readJsonStorage<Partial<Controls>>(key);
  return {
    speed: Math.min(180, Math.max(10, Number(v?.speed) || 45)),
    edge: Math.min(45, Math.max(0, Number(v?.edge) || 0)),
    swipe: v?.swipe === true, reverse: v?.reverse === true, lock: v?.lock === true,
    status: v?.status === true, advance: v?.advance === true,
  };
}
type Bridge = { setReadingOrientation?: (lock:boolean)=>void; batteryPercent?:()=>number };
const bridge = () => (window as Window & { JMShell?: Bridge }).JMShell;

function Clock() {
  const [now, setNow] = useState(new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()),15000);
    return () => clearInterval(timer);
  },[]);
  const battery = bridge()?.batteryPercent?.() ?? -1;
  return <span className="rounded-full bg-black/60 px-2 py-1 text-xs tabular-nums text-white">
    {now.toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"})}{battery >= 0 && battery <= 100 ? " · " + battery + "%" : ""}
  </span>;
}

type Options = {
  id:string; page:number; total:number; continuous:boolean; hasNext:boolean;
  jump:(page:number)=>void; chapter:(direction:number)=>void;
};
export function useReaderControls(options:Options) {
  const [prefs,setPrefs] = useState(load);
  const [running,setRunning] = useState(false);
  const [bottom,setBottom] = useState(false);
  const current = useRef(options);
  current.current = options;
  const {id,total,continuous,hasNext} = options;
  function update(patch:Partial<Controls>) {
    const next = {...prefs,...patch};
    setPrefs(next); writeJsonStorage(key,next);
  }

  useEffect(()=>{
    if (!prefs.lock) return;
    bridge()?.setReadingOrientation?.(true);
    return () => bridge()?.setReadingOrientation?.(false);
  },[prefs.lock]);

  useEffect(()=>{
    setBottom(false);
    let timer = 0;
    let advanced = false;
    function check() {
      const atEnd = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 3;
      setBottom(atEnd);
      if (!atEnd) { clearTimeout(timer); timer = 0; return; }
      if (!timer && !advanced && total && hasNext && !continuous && prefs.advance && !document.hidden) {
        timer = window.setTimeout(()=>{
          timer = 0;
          if (document.hidden || window.scrollY + window.innerHeight < document.documentElement.scrollHeight - 3) return;
          advanced = true;
          current.current.chapter(1);
        },1500);
      }
    }
    window.addEventListener("scroll",check,{passive:true});
    window.addEventListener("jm:reader-end",check);
    return ()=>{
      clearTimeout(timer);
      window.removeEventListener("scroll",check);
      window.removeEventListener("jm:reader-end",check);
    };
  },[id,total,continuous,hasNext,prefs.advance]);

  useEffect(()=>{
    if (!running) return;
    let frame = 0, prev = performance.now(), remainder = 0;
    const stop = () => setRunning(false);
    function tick(now:number) {
      if (document.hidden) { stop(); return; }
      remainder += Math.min(80, now-prev) * prefs.speed / 1000;
      prev = now;
      const pixels = Math.floor(remainder);
      remainder -= pixels;
      if (pixels > 0 && current.current.total) {
        window.scrollBy({top:pixels,behavior:"instant"});
        if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2) {
          window.dispatchEvent(new Event("jm:reader-end"));
          if (!current.current.hasNext || (!prefs.advance && !current.current.continuous)) { stop(); return; }
        }
      }
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
    document.addEventListener("visibilitychange",stop);
    window.addEventListener("pointerdown",stop);
    return ()=>{
      cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange",stop);
      window.removeEventListener("pointerdown",stop);
    };
  },[running,prefs.speed,prefs.advance]);

  function turn(direction:number) {
    const step = prefs.reverse ? -direction : direction;
    const {page,total,jump,chapter} = current.current;
    if (!total) return;
    if (page+step >= 1 && page+step <= total) jump(page+step);
    else chapter(step);
  }
  function tap(e:React.MouseEvent) {
    if (!prefs.edge || !(e.target instanceof Element) || !e.target.closest("[data-reading-image-layer]")) return;
    const x = e.clientX * 100 / window.innerWidth;
    if (x <= prefs.edge || x >= 100-prefs.edge) turn(x < 50 ? -1 : 1);
  }
  const toggle = (field:"swipe"|"reverse"|"lock"|"status"|"advance",label:string) =>
    <label className="flex min-h-9 items-center justify-between gap-2">{label}
      <input className="h-4 w-4 accent-accent" type="checkbox" checked={prefs[field]} onChange={e=>update({[field]:e.target.checked})}/>
    </label>;
  const panel = <div className="space-y-1 border-b border-zinc-200 pb-3 text-sm">
    <button className="mb-1 h-9 w-full rounded-xl bg-zinc-900 text-white" onClick={()=>setRunning(true)}>自动滚动 · 触屏暂停</button>
    <label className="block">速度 · {prefs.speed} 像素/秒
      <input type="range" className="block w-full accent-accent" min="10" max="180" step="5" value={prefs.speed} onChange={e=>update({speed:e.target.valueAsNumber})}/>
    </label>
    {toggle("swipe","左右滑动翻页")}
    <label className="block">点击翻页 · {prefs.edge ? "左右各 " + prefs.edge + "%" : "关闭"}
      <input type="range" className="block w-full accent-accent" min="0" max="45" step="5" value={prefs.edge} onChange={e=>update({edge:e.target.valueAsNumber})}/>
    </label>
    {toggle("reverse","反转翻页方向")}
    {bridge()?.setReadingOrientation && toggle("lock","锁定当前屏幕方向")}
    {toggle("status","显示时间与电量")}
    {!continuous && toggle("advance","到达末尾 1.5 秒后进入下一话")}
  </div>;
  const overlay = <div className="pointer-events-none fixed right-3 top-[calc(var(--safe-area-top,0px)+0.6rem)] z-30 flex flex-col items-end gap-2">
    {prefs.status && <Clock/>}
    {running && <span className="rounded-full bg-black/60 px-2 py-1 text-xs text-white">自动滚动中</span>}
    {bottom && total>0 && <span className="rounded-full bg-black/60 px-2 py-1 text-xs text-white">{!hasNext?"已到最后一话":prefs.advance && !continuous?"即将进入下一话":"本话结束"}</span>}
  </div>;
  return {panel,overlay,tap,swipe:prefs.swipe ? turn : undefined,running};
}
