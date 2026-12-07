import { useEffect, useRef, useState } from "react";

import { registerBackHandler } from "../platform/shell";
import { formatShareText, type SharedAlbumItem } from "../share/sharedLists";
import Modal from "./Modal";
import { useToast } from "./Toast";

export default function ShareTextDialog({ name, albums, pendingNames = [], onClose }: {
  name: string;
  albums: SharedAlbumItem[];
  pendingNames?: string[];
  onClose: () => void;
}) {
  const { showToast } = useToast();
  const [shareName, setShareName] = useState(name);
  const preview = useRef<HTMLTextAreaElement>(null);
  const text = [formatShareText(shareName, albums), ...pendingNames.map((name) => name.trim())].filter(Boolean).join("\n");
  useEffect(() => registerBackHandler(() => {
    onClose();
    return true;
  }), [onClose]);

  const copy = async () => {
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      const field = preview.current;
      if (field) {
        field.focus();
        field.select();
        field.setSelectionRange(0, field.value.length);
        try {
          copied = document.execCommand("copy");
        } catch {
          // Keep the preview selected so it can be copied manually.
        }
      }
    }
    const count = albums.length
      ? `${albums.length} 部作品${pendingNames.length ? `和 ${pendingNames.length} 条待搜索名称` : ""}`
      : `${pendingNames.length} 条待搜索名称`;
    if (copied) onClose();
    showToast({ ok: copied, text: copied ? `已复制 ${count}的分享文本` : "无法自动复制，请手动复制分享文本" });
  };

  return (
    <Modal label="分享书单" className="w-[calc(100%_-_2rem)] max-w-sm rounded-xl border border-zinc-200 bg-surface p-5 text-zinc-900 shadow-xl" onClose={onClose}>
      <h2 className="text-base font-semibold">分享书单</h2>
      <div className="mt-4 space-y-3">
        <label className="block text-sm">
          合集名称（选填）
          <input value={shareName} onChange={(event) => setShareName(event.currentTarget.value)} placeholder="留空时省略书单名称" className="mt-1 h-10 w-full rounded-md border border-zinc-300 bg-surface px-3" />
        </label>
        <label className="block text-sm">
          分享文本
          <textarea ref={preview} readOnly value={text} rows={7} className="mt-1 block w-full rounded-md border border-zinc-300 bg-zinc-50 p-2.5 text-sm" />
        </label>
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" onClick={onClose} className="h-9 rounded-pill border border-zinc-300 px-4 text-sm">取消</button>
        <button type="button" onClick={() => void copy()} className="h-9 rounded-pill border border-accent bg-accent/[0.12] px-4 text-sm font-medium text-accent">一键复制</button>
      </div>
    </Modal>
  );
}
