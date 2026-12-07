import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowLeft, Heart, Plus, Search, Share2, X } from "lucide-react";

import { isAccountSession, type Session } from "../auth/session";
import { isKnownFavorite, subscribeFavoriteIds } from "../cache/favoriteIds";
import AlbumGridCard from "../components/AlbumGridCard";
import ConfirmDialog from "../components/ConfirmDialog";
import CoverImage from "../components/CoverImage";
import EmptyState from "../components/EmptyState";
import ListViewToggle from "../components/ListViewToggle";
import Modal from "../components/Modal";
import ShareTextDialog from "../components/ShareTextDialog";
import { useToast } from "../components/Toast";
import VirtualGrid from "../components/VirtualGrid";
import { getImgBase } from "../config/endpoints";
import { useLongPress } from "../hooks/useLongPress";
import { usePersistedViewMode, type ViewMode } from "../hooks/usePersistedViewMode";
import { registerBackHandler } from "../platform/shell";
import {
  addSharedBooklist, deleteSharedBooklist, getSharedBooklists, parseShareText, removeSharedAlbum,
  removeSharedPendingName, renameSharedBooklist, subscribeSharedBooklists,
  type SharedAlbumItem, type SharedBooklist,
} from "../share/sharedLists";
import { writeStorage } from "../utils/storage";

const sharedPath = "/home/shared";
const buttonClass = "inline-flex h-9 shrink-0 items-center justify-center gap-1 rounded-pill border border-zinc-300 px-3 text-xs hover:bg-zinc-50 disabled:opacity-50";
const primaryClass = "inline-flex h-9 shrink-0 items-center justify-center gap-1 rounded-pill border border-accent bg-accent/[0.12] px-3 text-xs font-medium text-accent disabled:opacity-50";
const modalClass = "w-[calc(100%_-_2rem)] max-w-sm rounded-xl border border-zinc-200 bg-surface p-5 text-zinc-900 shadow-xl";
const inputClass = "block w-full rounded-md border border-zinc-300 bg-surface px-3 text-sm";

type PendingAnchor = { name: string; offset: number };
let savedPosition: { listId: string; top: number; stripLeft: number; pending?: PendingAnchor } | undefined;

type Dialog =
  | { type: "import" }
  | { type: "actions" | "rename" | "forward" | "delete"; list: SharedBooklist }
  | { type: "remove"; list: SharedBooklist; album: SharedAlbumItem };

function BooklistPill({ list, selected, onSelect, onActions }: {
  list: SharedBooklist;
  selected: boolean;
  onSelect: () => void;
  onActions: () => void;
}) {
  const press = useLongPress(onActions);
  return (
    <button
      {...press}
      type="button"
      aria-pressed={selected}
      title={list.name}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
        event.preventDefault();
        onActions();
      }}
      className={"h-9 shrink-0 select-none whitespace-nowrap rounded-pill border px-3 text-xs " +
        (selected ? "border-accent bg-accent/[0.12] font-medium text-accent" : "border-zinc-200 bg-surface text-zinc-700")}
    >
      {list.name} ({list.albums.length + list.pendingNames.length})
    </button>
  );
}

function SharedAlbumCard({ album, favorited, viewMode, onOpen, onRemove }: {
  album: SharedAlbumItem;
  favorited: boolean;
  viewMode: ViewMode;
  onOpen: () => void;
  onRemove: () => void;
}) {
  const press = useLongPress(onRemove);
  const { aid } = album;
  const title = album.title || `JM${aid}`;
  const coverUrl = `${getImgBase()}/media/albums/${aid}_3x4.jpg`;
  return (
    <div
      {...press}
      className="grid min-w-0 select-none"
      onKeyDown={(event) => {
        if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
        event.preventDefault();
        onRemove();
      }}
    >
      {viewMode === "card" ? (
        <AlbumGridCard aid={aid} title={title} author={null} coverUrl={coverUrl} favorited={favorited} onOpen={onOpen} />
      ) : (
        <button type="button" onClick={onOpen} className="flex w-full items-center gap-3 rounded-lg border border-zinc-200 bg-surface p-2.5 text-left">
          <CoverImage src={coverUrl} alt="" aid={aid} className="h-16 w-12 shrink-0 rounded-md object-cover" />
          <span className="min-w-0 flex-1">
            <span className="line-clamp-2 text-sm font-medium text-zinc-900">{title}</span>
            <span className="mt-1 flex items-center gap-2 text-xs text-zinc-500">
              <span>JM{aid}</span>
              {favorited ? (
                <span className="inline-flex items-center gap-1 text-zinc-700">
                  <Heart className="h-3 w-3 fill-rose-500 text-rose-500" aria-hidden="true" /> 已收藏
                </span>
              ) : null}
            </span>
          </span>
        </button>
      )}
    </div>
  );
}

export default function SharedListsPage({ session }: { session: Session }) {
  const navigate = useNavigate();
  const location = useLocation();
  const { showToast } = useToast();
  const uid = isAccountSession(session) ? String(session.user.uid).trim() : null;
  const [lists, setLists] = useState(getSharedBooklists);
  const [initialPosition] = useState(() => savedPosition);
  const [selectedId, setSelectedId] = useState(initialPosition?.listId);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [name, setName] = useState("");
  const [raw, setRaw] = useState("");
  const [pasteMessage, setPasteMessage] = useState("");
  const [viewMode, setViewMode] = usePersistedViewMode("jm_view_shared");
  const booklistStrip = useRef<HTMLDivElement>(null);
  const shareInput = useRef<HTMLTextAreaElement>(null);
  const [, refreshFavoriteBadges] = useState(0);
  const current = lists.find(({ id }) => id === selectedId) ?? lists[0];
  const currentId = current?.id;
  const favoriteAids = new Set(uid ? current?.albums.filter(({ aid }) => isKnownFavorite(uid, [aid]) === true).map(({ aid }) => aid) : []);
  const importing = dialog?.type === "import";
  const importContent = importing && raw.trim() ? parseShareText(raw, name) : null;
  const albumCount = importContent?.albums.length ?? 0;
  const pendingCount = importContent?.pendingNames.length ?? 0;
  const canImport = albumCount + pendingCount > 0;

  useLayoutEffect(() => {
    const refresh = () => setLists(getSharedBooklists());
    const unsubscribe = subscribeSharedBooklists(refresh);
    refresh();
    return unsubscribe;
  }, []);

  useLayoutEffect(() => {
    if (!uid) return;
    return subscribeFavoriteIds(uid, () => refreshFavoriteBadges((value) => value + 1));
  }, [uid]);

  useLayoutEffect(() => {
    if (booklistStrip.current) booklistStrip.current.scrollLeft = initialPosition?.stripLeft ?? 0;
    const restore = () => {
      const pending = initialPosition?.pending;
      const anchor = pending && Array.from(document.querySelectorAll<HTMLElement>("[data-shared-pending]"))
        .find((row) => row.dataset.sharedPending === pending.name);
      const top = anchor && pending
        ? window.scrollY + anchor.getBoundingClientRect().top - pending.offset
        : initialPosition?.top ?? 0;
      window.scrollTo({ top, behavior: "instant" });
    };
    restore();
    const frame = window.requestAnimationFrame(restore);
    return () => window.cancelAnimationFrame(frame);
  }, [initialPosition]);

  const savePosition = useCallback((pending?: PendingAnchor) => {
    if (currentId) {
      savedPosition = { listId: currentId, top: window.scrollY, stripLeft: booklistStrip.current?.scrollLeft ?? 0, pending };
    }
  }, [currentId]);

  const fromSettings = location.state?.fromSettings === true;
  const backToSettings = useCallback(() => {
    savePosition();
    if (fromSettings) navigate(-1);
    else navigate("/home/settings", { replace: true });
  }, [fromSettings, navigate, savePosition]);

  useEffect(() => registerBackHandler(() => {
    if (dialog) setDialog(null);
    else backToSettings();
    return true;
  }), [backToSettings, dialog]);

  const openImport = () => {
    setName("");
    setRaw("");
    setPasteMessage("");
    setDialog({ type: "import" });
  };
  const pasteShareText = async () => {
    const field = shareInput.current;
    if (!field) return;
    try {
      const text = await navigator.clipboard.readText();
      if (shareInput.current !== field) return;
      if (text.trim()) {
        setRaw(text);
        setPasteMessage("");
      } else {
        setPasteMessage("剪贴板为空");
      }
    } catch {
      if (shareInput.current === field) {
        setPasteMessage("无法自动读取剪贴板，请长按输入框手动粘贴");
      }
    } finally {
      if (shareInput.current === field) field.focus();
    }
  };
  const saveImport = () => {
    if (!importContent || !canImport) return;
    const list = addSharedBooklist(importContent);
    if (list) {
      setSelectedId(list.id);
      setDialog(null);
    }
    showToast({ ok: Boolean(list), text: list ? `已导入「${list.name}」` : "无法保存书单" });
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <button type="button" aria-label="返回我的" onClick={backToSettings} className="flex h-9 w-9 shrink-0 items-center justify-center rounded-pill border border-zinc-200 bg-surface text-zinc-700">
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          </button>
          <h1 className="text-lg font-semibold text-zinc-900">他人分享</h1>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <ListViewToggle value={viewMode} onChange={setViewMode} />
          <button type="button" onClick={openImport} className={primaryClass}>
            <Plus className="h-4 w-4" aria-hidden="true" />导入
          </button>
        </div>
      </div>

      {current ? (
        <>
          <div ref={booklistStrip} className="flex min-w-0 gap-2 overflow-x-auto overscroll-x-contain py-1" role="group" aria-label="分享书单">
            {lists.map((list) => (
              <BooklistPill key={list.id} list={list} selected={current.id === list.id} onSelect={() => setSelectedId(list.id)} onActions={() => setDialog({ type: "actions", list })} />
            ))}
          </div>
          <div className="flex items-center justify-between gap-2">
            <p className="min-w-0 text-sm text-zinc-700">
              共 {current.albums.length} 部{uid ? ` · 已收藏 ${favoriteAids.size}` : ""}{current.pendingNames.length ? ` · 待搜索 ${current.pendingNames.length} 条` : ""}
            </p>
            <button type="button" className={buttonClass} onClick={() => setDialog({ type: "forward", list: current })}>
              <Share2 className="h-3.5 w-3.5" aria-hidden="true" />转发
            </button>
          </div>
          {current.albums.length ? (
            <VirtualGrid
              key={current.id}
              items={current.albums}
              viewMode={viewMode}
              gapClassName={viewMode === "card" ? "gap-x-4 gap-y-5" : "gap-2"}
              getKey={({ aid }) => aid}
              renderItem={(album) => (
                <SharedAlbumCard
                  album={album}
                  favorited={favoriteAids.has(album.aid)}
                  viewMode={viewMode}
                  onOpen={() => {
                    savePosition();
                    navigate(`/detail/${album.aid}`, { state: { fromPath: sharedPath, historyBack: true } });
                  }}
                  onRemove={() => setDialog({ type: "remove", list: current, album })}
                />
              )}
            />
          ) : null}
          {current.pendingNames.length ? (
            <section className="rounded-lg border border-zinc-200 bg-surface px-3 py-2">
              <h2 className="py-2 text-sm font-semibold text-zinc-900">待搜索名称（{current.pendingNames.length} 条）</h2>
              <ul className="divide-y divide-zinc-200">
                {current.pendingNames.map((pendingName) => (
                  <li key={pendingName} data-shared-pending={pendingName} className="flex items-center gap-2 py-2">
                    <span className="min-w-0 flex-1 break-words text-sm text-zinc-900">{pendingName}</span>
                    <button type="button" className={primaryClass} onClick={(event) => {
                      if (!writeStorage("jm_search_prefill", pendingName)) {
                        showToast({ ok: false, text: "无法载入待搜索名称" });
                        return;
                      }
                      const offset = event.currentTarget.parentElement?.getBoundingClientRect().top ?? 0;
                      savePosition({ name: pendingName, offset });
                      navigate("/home/home?search=1", { state: { returnTo: sharedPath, searchReturnBack: true } });
                    }}>
                      <Search className="h-3.5 w-3.5" aria-hidden="true" />搜索
                    </button>
                    <button type="button" aria-label={`移除待搜索名称 ${pendingName}`} onClick={() => {
                      if (!removeSharedPendingName(current.id, pendingName)) showToast({ ok: false, text: "无法移除名称" });
                    }} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-pill border border-zinc-200 text-zinc-600">
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : !current.albums.length ? <EmptyState title="这个书单暂无作品" /> : null}
        </>
      ) : (
        <EmptyState
          title="还没有分享书单"
          description="支持 JM 分享格式、纯号码换行，以及作品号与待搜索名称混排。"
          action={<button type="button" className={primaryClass} onClick={openImport}>导入他人分享</button>}
        />
      )}

      {importing ? (
        <Modal label="导入他人分享" className={modalClass} onClose={() => setDialog(null)} initialFocusRef={shareInput}>
          <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); saveImport(); }}>
            <h2 className="text-base font-semibold">导入他人分享</h2>
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="share-import-text" className="text-sm">分享文本</label>
                <button type="button" className="h-7 rounded-pill border border-zinc-300 px-3 text-xs hover:bg-zinc-50" onClick={() => void pasteShareText()}>粘贴</button>
              </div>
              <textarea
                id="share-import-text"
                ref={shareInput}
                autoFocus
                value={raw}
                onChange={(event) => {
                  setRaw(event.currentTarget.value);
                  setPasteMessage("");
                }}
                rows={7}
                className={inputClass + " py-2"}
                placeholder={"#JM分享|合集名称\n420686\n512345\n待搜索的作品名"}
              />
              <div aria-live="polite" className="space-y-1 text-xs text-zinc-600">
                {importContent ? (
                  <p>{canImport ? `已识别 ${albumCount} 部作品${pendingCount ? ` · ${pendingCount} 条待搜索名称` : ""}` : "暂未识别到有效内容"}</p>
                ) : null}
                {pasteMessage ? <p>{pasteMessage}</p> : null}
              </div>
            </div>
            <label className="block space-y-1 text-sm">
              <span>书单名称（选填）</span>
              <input value={name} onChange={(event) => setName(event.currentTarget.value)} placeholder="留空将自动使用首行名称或日期" className={inputClass + " h-10"} />
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" className={buttonClass} onClick={() => setDialog(null)}>取消</button>
              <button type="submit" className={primaryClass} disabled={!canImport}>导入</button>
            </div>
          </form>
        </Modal>
      ) : null}
      {dialog?.type === "actions" ? (
        <Modal label="书单操作" className={modalClass} onClose={() => setDialog(null)}>
          <h2 className="break-words text-base font-semibold">{dialog.list.name}</h2>
          <div className="mt-4 grid gap-2">
            <button type="button" className={buttonClass} onClick={() => {
              setName(dialog.list.name);
              setDialog({ type: "rename", list: dialog.list });
            }}>重命名</button>
            <button type="button" className={buttonClass} onClick={() => setDialog({ type: "forward", list: dialog.list })}>复制转发</button>
            <button type="button" className={buttonClass + " text-red-600"} onClick={() => setDialog({ type: "delete", list: dialog.list })}>删除书单</button>
            <button type="button" className={buttonClass} onClick={() => setDialog(null)}>取消</button>
          </div>
        </Modal>
      ) : null}
      {dialog?.type === "rename" ? (
        <Modal label="重命名书单" className={modalClass} onClose={() => setDialog(null)}>
          <form className="space-y-3" onSubmit={(event) => {
            event.preventDefault();
            const ok = renameSharedBooklist(dialog.list.id, name);
            if (ok) setDialog(null);
            showToast({ ok, text: ok ? "已重命名书单" : "无法重命名书单" });
          }}>
            <h2 className="text-base font-semibold">重命名书单</h2>
            <input autoFocus value={name} onChange={(event) => setName(event.currentTarget.value)} aria-label="书单名称" className={inputClass + " h-10"} />
            <div className="flex justify-end gap-2">
              <button type="button" className={buttonClass} onClick={() => setDialog(null)}>取消</button>
              <button type="submit" className={primaryClass} disabled={!name.trim()}>保存</button>
            </div>
          </form>
        </Modal>
      ) : null}
      {dialog?.type === "forward" ? <ShareTextDialog {...dialog.list} onClose={() => setDialog(null)} /> : null}
      <ConfirmDialog
        open={dialog?.type === "delete" || dialog?.type === "remove"}
        title={dialog?.type === "delete" ? `删除书单「${dialog.list.name}」？` :
          dialog?.type === "remove" ? `从书单移除《${dialog.album.title || `JM${dialog.album.aid}`}》？` : ""}
        confirmLabel={dialog?.type === "delete" ? "删除书单" : "移除作品"}
        danger
        onCancel={() => setDialog(null)}
        onConfirm={() => {
          const ok = dialog?.type === "delete" ? deleteSharedBooklist(dialog.list.id) :
            dialog?.type === "remove" && removeSharedAlbum(dialog.list.id, dialog.album.aid);
          setDialog(null);
          showToast({ ok, text: ok ? (dialog?.type === "delete" ? "已删除书单" : "已移除作品") : "无法保存书单变更" });
        }}
      />
    </div>
  );
}
