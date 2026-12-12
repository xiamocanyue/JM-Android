import {recordEvent} from "../auth/daily";

let lastReport = 0;
export function validAlbum(aid: unknown, title?:unknown, author?:unknown, cover?:unknown) {
  const valid = /^[1-9]\d*$/.test(String(aid ?? "").trim()) &&
    !(String(title ?? "").trim().toLowerCase()==="zq" && !author && !cover);
  if (!valid && Date.now()-lastReport>60000) {
    lastReport = Date.now();
    recordEvent("已过滤异常作品条目");
  }
  return valid;
}
