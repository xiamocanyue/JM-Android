import { useEffect, useState } from "react";
import {diagnostics} from "../auth/daily";

export default function Diagnostics() {
  const [rows,setRows] = useState(diagnostics);
  useEffect(()=>{
    const refresh=()=>setRows(diagnostics());
    window.addEventListener("jm:diagnostics",refresh);
    return ()=>window.removeEventListener("jm:diagnostics",refresh);
  },[]);
  return <details className="rounded-xl border border-zinc-200 bg-surface p-4 text-sm">
    <summary className="cursor-pointer font-medium">运行记录</summary>
    <p className="py-2 text-xs text-zinc-500">仅在本机保留最近 30 条事件，不含账号、密码及接口内容。</p>
    {rows.map((row,i)=><div key={i} className="flex justify-between gap-2 py-1 text-xs">
      <span>{row.event}</span><time className="text-zinc-500">{new Date(row.time).toLocaleString()}</time>
    </div>)}
    {rows.length ? <button className="mt-2 text-xs text-accent" onClick={()=>{localStorage.removeItem("jm_diagnostics_v1");setRows([])}}>清空记录</button> : <p>暂无记录</p>}
  </details>;
}