import {useSearchParams} from "react-router-dom";
import Updates, {useUnread} from "../follow/Updates";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Heart, Plus } from "lucide-react";

import { isAccountSession, loadSession, type Session } from "../auth/session";
import { isKnownFavorite, parseFavoriteFlag, recordFavoriteIds, subscribeFavoriteIds } from "../cache/favoriteIds";
import AlbumFeedFooter from "../components/AlbumFeedFooter";
import AlbumFeedSkeleton from "../components/AlbumFeedSkeleton";
import AlbumGridCard from "../components/AlbumGridCard";
import BackToTopButton from "../components/BackToTopButton";
import ConfirmDialog from "../components/ConfirmDialog";
import CoverImage from "../components/CoverImage";
import EmptyState from "../components/EmptyState";
import ListViewToggle from "../components/ListViewToggle";
import Modal from "../components/Modal";
import PullRefreshContainer from "../components/PullRefreshContainer";
import { useToast } from "../components/Toast";
import VirtualGrid from "../components/VirtualGrid";
import {
  authorAvatarPalette, followAuthor, getFollowedAuthors, normalizeAuthorKey, pinFollowedAuthor,
  subscribeFollowedAuthors, unfollowAuthor, updateFollowedAuthorCover, type FollowedAuthor,
} from "../follow/followedAuthors";
import { useAlbumFeed, type AlbumEntry, type AlbumFeedSnapshot } from "../hooks/useAlbumFeed";
import { useLongPress } from "../hooks/useLongPress";
import { usePersistedViewMode } from "../hooks/usePersistedViewMode";
import { registerBackHandler } from "../platform/shell";
import { createSearchAdapter } from "../sources/searchAdapter";

const search = createSearchAdapter();
const sorts = search.sorts.filter(({ key }) => key === "mr" || key === "mv" || key === "tf");
const lastSelection = new Map<string, { key: string; sort: string }>();
const snapshots = new Map<string, { feed: AlbumFeedSnapshot; scrollY: number }>();
const buttonClass = "min-h-9 rounded-pill border border-zinc-300 px-3 text-xs text-zinc-700 hover:bg-zinc-50";
const modalClass = "w-[calc(100%-2rem)] max-w-sm rounded-xl border border-zinc-200 bg-surface p-5 text-zinc-900 shadow-xl";
const thumbClass = "flex h-[68px] w-[52px] items-center justify-center overflow-hidden rounded-xl";

type PageProps = {
  session: Session;
  onAuthExpired: () => Promise<boolean>;
  onOpenComic: (aid: string) => void;
};

function AuthorCard({ author, selected, onSelect, onActions }: {
  author: FollowedAuthor;
  selected: boolean;
  onSelect: () => void;
  onActions: () => void;
}) {
  const press = useLongPress(onActions);
  return (
    <button
      {...press}
      type="button"
      title={author.name}
      aria-pressed={selected}
      data-selected-author={selected || undefined}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
        event.preventDefault();
        onActions();
      }}
      className="flex w-[56px] shrink-0 select-none flex-col items-center gap-1.5"
    >
      <span className={[thumbClass, selected ? "ring-2 ring-accent ring-offset-1 ring-offset-zinc-100" : ""].join(" ")}>
        {author.cover ? (
          <CoverImage src={author.cover} className="h-full w-full object-contain" />
        ) : (
          <span className="flex h-full w-full items-center justify-center text-lg font-semibold" style={authorAvatarPalette(author.name)}>
            {Array.from(author.name.trim())[0]}
          </span>
        )}
      </span>
      <span className={["w-[56px] truncate text-center text-[11px]", selected ? "font-semibold text-accent" : "text-zinc-600"].join(" ")}>
        {author.name}
      </span>
    </button>
  );
}

function AuthorWorks({ uid, author, sort, account, session, onAuthExpired, onOpenComic, onSort, onUnfollow, favoritesFirst, onToggleFavoritesFirst }: PageProps & {
  uid: string;
  author: FollowedAuthor;
  sort: string;
  account: boolean;
  favoritesFirst: boolean;
  onToggleFavoritesFirst: () => void;
  onSort: (sort: string) => void;
  onUnfollow: () => void;
}) {
  const { name: query, cover } = author;
  const scope = JSON.stringify([uid, normalizeAuthorKey(query), sort]);
  const [initial] = useState(() => snapshots.get(scope));
  const [viewMode, setViewMode] = usePersistedViewMode("jm_view_following");
  const [, refreshFavoriteBadges] = useState(0);
  const cookiesRef = useRef(session.cookies);
  const coverRef = useRef(cover);
  cookiesRef.current = session.cookies;
  coverRef.current = cover;
  useEffect(() => {
    if (!account) return;
    return subscribeFavoriteIds(uid, () => refreshFavoriteBadges((value) => value + 1));
  }, [account, uid]);

  const fetchPage = useCallback(async (page: number) => {
    const current = loadSession();
    const cookies = account && current && String(current.user.uid).trim() === uid ? current.cookies : cookiesRef.current;
    const result = await search.fetchPage({ query, sort, page, cookies });
    const favorites: string[] = [];
    const items = result.list.flatMap((item): AlbumEntry[] => {
      const aid = search.itemId(item);
      if (!aid || aid === "-1") return [];
      if (parseFavoriteFlag((item as { is_favorite?: unknown })?.is_favorite) === true) favorites.push(aid);
      return [{ aid, title: search.itemTitle(item) || ("JM" + aid), author: search.itemAuthor(item), coverUrl: search.itemCover(item) }];
    });
    if (account && favorites.length) recordFavoriteIds(uid, favorites);
    if (page === 1 && !coverRef.current && items[0]?.coverUrl) updateFollowedAuthorCover(uid, query, items[0].coverUrl);
    return { items, total: result.total, count: result.list.length, pageKey: items.map(({ aid }) => aid).join(",") };
  }, [account, query, sort, uid]);

  const { feed, busy, failure, refresh, loadMore, retry } = useAlbumFeed(fetchPage, onAuthExpired, initial?.feed);
  const feedRef = useRef(feed);
  const scrollY = useRef(initial?.scrollY ?? 0);
  const savePosition = useCallback(() => {
    if (feedRef.current.nextPage <= 1) return;
    snapshots.delete(scope);
    snapshots.set(scope, { feed: feedRef.current, scrollY: scrollY.current });
    if (snapshots.size > 12) {
      const first = snapshots.keys().next().value;
      if (first !== undefined) snapshots.delete(first);
    }
  }, [scope]);

  useLayoutEffect(() => { feedRef.current = feed; }, [feed]);
  useLayoutEffect(() => {
    const top = initial?.scrollY ?? 0;
    const restore = () => window.scrollTo({ top, behavior: "instant" });
    restore();
    const frame = top > 0 ? window.requestAnimationFrame(restore) : 0;
    const track = () => { scrollY.current = window.scrollY; };
    window.addEventListener("scroll", track, { passive: true });
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("scroll", track);
      savePosition();
    };
  }, [initial, savePosition]);

  const open = (aid: string) => {
    scrollY.current = window.scrollY;
    savePosition();
    onOpenComic(aid);
  };
  const cards = feed.buffer.slice(0, feed.limit);
  const favoriteAids = new Set(account ? cards.filter(({ aid }) => isKnownFavorite(uid, [aid]) === true).map(({ aid }) => aid) : []);
  const loadedFavoriteCount = favoriteAids.size;
  const sortedCards = favoritesFirst
    ? [...cards.filter(({ aid }) => favoriteAids.has(aid)), ...cards.filter(({ aid }) => !favoriteAids.has(aid))]
    : cards;
  const sortButton = (active: boolean) => "h-8 whitespace-nowrap rounded-pill border px-1.5 text-xs " +
    (active ? "border-accent bg-accent/[0.12] font-medium text-accent" : "border-zinc-300 text-zinc-700 hover:bg-zinc-50");

  return (
    <PullRefreshContainer onRefresh={refresh} className="flex min-w-0 flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="min-w-0 break-words text-sm font-semibold text-zinc-900">
          {query}{feed.total === null ? "" : " · 共 " + feed.total + " 部"}{account ? " · 已收藏 " + loadedFavoriteCount : ""}
        </h2>
        <div className="flex shrink-0 items-center gap-1.5">
          <ListViewToggle value={viewMode} onChange={setViewMode} />
          <button type="button" className={sortButton(false)} onClick={onUnfollow}>取消关注</button>
        </div>
      </div>
      <div className="grid grid-cols-4 gap-1.5" role="group" aria-label="作品排序">
        {sorts.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            aria-pressed={key === sort}
            onClick={() => onSort(key)}
            className={sortButton(key === sort)}
          >{label}</button>
        ))}
        <button type="button" aria-pressed={favoritesFirst} onClick={onToggleFavoritesFirst} className={sortButton(favoritesFirst)}>
          收藏优先
        </button>
      </div>
      {cards.length ? (
        <VirtualGrid
          items={sortedCards}
          viewMode={viewMode}
          gapClassName={viewMode === "card" ? "gap-x-4 gap-y-5" : "gap-2"}
          getKey={({ aid }) => aid}
          renderItem={(item) => {
            const favorited = favoriteAids.has(item.aid);
            return viewMode === "card" ? (
              <AlbumGridCard {...item} favorited={favorited} onOpen={() => open(item.aid)} />
            ) : (
              <button type="button" onClick={() => open(item.aid)} className="flex w-full items-center gap-3 rounded-lg border border-zinc-200 bg-surface p-2.5 text-left">
                <span className="relative h-16 w-12 shrink-0 overflow-hidden rounded-md">
                  <CoverImage src={item.coverUrl} alt="" aid={item.aid} className="h-full w-full object-cover" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="line-clamp-2 text-sm font-medium text-zinc-900">{item.title}</span>
                  <span className="mt-1 block truncate text-xs text-zinc-500">{item.author || query} · JM{item.aid}</span>
                  {favorited ? (
                    <span className="mt-1 inline-flex items-center gap-1 text-[10px] text-zinc-600">
                      <Heart className="h-3 w-3 fill-rose-500 text-rose-500" aria-hidden="true" />已收藏
                    </span>
                  ) : null}
                </span>
              </button>
            );
          }}
        />
      ) : busy ? <AlbumFeedSkeleton viewMode={viewMode} /> : !failure && !feed.hasMore ? <EmptyState title="暂无作品" /> : null}
      <AlbumFeedFooter
        busy={busy}
        loaded={cards.length}
        hasMore={feed.hasMore || feed.buffer.length > feed.limit}
        error={failure?.text}
        onMore={() => void loadMore()}
        onRetry={() => void retry()}
      />
      <BackToTopButton />
    </PullRefreshContainer>
  );
}

function FollowingShelf(props: PageProps & { uid: string; account: boolean }) {
  const { uid } = props;
  const { showToast } = useToast();
  const [params,setParams] = useSearchParams();
  const updates=params.get("tab")==="updates";
  const setUpdates=(enabled:boolean)=>setParams(enabled ? {tab:"updates"} : {},{replace:true});
  const unread = useUnread(uid);
  const [authors, setAuthors] = useState(() => getFollowedAuthors(uid));
  const [selection, setSelection] = useState(() => lastSelection.get(uid));
  const [favoritesFirst, setFavoritesFirst] = useState(false);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [actions, setActions] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const authorStrip = useRef<HTMLDivElement>(null);
  const selected = authors.find((author) => normalizeAuthorKey(author.name) === selection?.key) ?? authors[0];
  const selectedKey = selected ? normalizeAuthorKey(selected.name) : "";
  const sort = selection?.sort ?? "mr";

  useLayoutEffect(() => {
    const update = () => setAuthors(getFollowedAuthors(uid));
    const unsubscribe = subscribeFollowedAuthors(update);
    update();
    return unsubscribe;
  }, [uid]);
  useLayoutEffect(() => {
    if (!selectedKey) lastSelection.delete(uid);
    else lastSelection.set(uid, { key: selectedKey, sort });
    const strip = authorStrip.current;
    const card = strip?.querySelector<HTMLElement>("[data-selected-author]");
    if (!strip || !card) return;
    const safe = 4;
    if (card.offsetLeft < strip.scrollLeft + safe) strip.scrollLeft = card.offsetLeft - safe;
    const right = card.offsetLeft + card.offsetWidth + safe;
    if (right > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = right - strip.clientWidth;
  }, [selectedKey, sort, uid, authors,updates]);
  useEffect(() => {
    if (!adding && !actions && !confirm) return;
    return registerBackHandler(() => {
      if (confirm) setConfirm(null);
      else if (actions) setActions(null);
      else setAdding(false);
      return true;
    });
  }, [actions, adding, confirm]);

  const select = (key: string, nextSort = sort) => setSelection({ key, sort: nextSort });
  const openAdd = () => { setName(""); setAdding(true); };
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex justify-center gap-8 border-b border-zinc-200 text-sm font-semibold">
        {["关注作者","最近更新"].map((title,i)=><button key={title} aria-pressed={updates===!!i}
          className={"inline-flex h-11 items-center gap-1.5 border-b-2 px-1 "+(updates===!!i?"border-accent text-accent":"border-transparent text-zinc-500")}
          onClick={()=>setUpdates(!!i)}>{title}
          {i===1 && unread>0 && <span className="rounded-full bg-red-500 px-1.5 py-0.5 text-[10px] text-white">{unread>99?"99+":unread}</span>}
        </button>)}
      </div>
      <Updates uid={uid} open={props.onOpenComic} visible={updates} refreshAuth={props.onAuthExpired} />
      {!updates && <>
      {authors.length ? (
        <div className="flex items-start gap-1 rounded-xl border border-zinc-200 bg-surface px-2 py-1">
          <div
            ref={authorStrip}
            role="group"
            aria-label="已关注作者"
            className="relative flex min-w-0 flex-1 gap-2 overflow-x-auto overscroll-x-contain px-2 py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {authors.map((author) => {
              const key = normalizeAuthorKey(author.name);
              return <AuthorCard key={key} author={author} selected={key === selectedKey} onSelect={() => select(key)} onActions={() => setActions(author.name)} />;
            })}
          </div>
          <button type="button" onClick={openAdd} aria-label="添加关注作者" className="flex w-[56px] shrink-0 flex-col items-center gap-1.5 py-2 text-zinc-600 hover:text-accent">
            <span className={thumbClass + " border border-dashed border-zinc-300"}><Plus className="h-5 w-5" aria-hidden="true" /></span>
            <span className="text-[11px]">添加</span>
          </button>
        </div>
      ) : (
        <EmptyState
          title="还没有关注的作者"
          description="可以按作者名添加，也可以在漫画详情页一键关注。"
          action={<button type="button" className={buttonClass} onClick={openAdd}>添加关注作者</button>}
        />
      )}
      {selected ? (
        <AuthorWorks
          {...props}
          key={JSON.stringify([selectedKey, sort])}
          author={selected}
          sort={sort}
          favoritesFirst={favoritesFirst}
          onToggleFavoritesFirst={() => setFavoritesFirst((enabled) => !enabled)}
          onSort={(next) => select(selectedKey, next)}
          onUnfollow={() => setConfirm(selected.name)}
        />
      ) : null}
      </>}
      {adding ? (
        <Modal label="添加关注作者" className={modalClass} onClose={() => setAdding(false)}>
          <form className="space-y-3" onSubmit={(event) => {
            event.preventDefault();
            const key = normalizeAuthorKey(name);
            if (!key) return;
            const existing = authors.some((author) => normalizeAuthorKey(author.name) === key);
            if (!existing && !followAuthor(uid, name.trim())) {
              showToast({ ok: false, text: "无法保存关注" });
              return;
            }
            select(key);
            setAdding(false);
            showToast({ ok: true, text: existing ? "已关注该作者" : "已关注 " + name.trim() });
          }}>
            <h2 className="text-base font-semibold">添加关注作者</h2>
            <input autoFocus aria-label="作者名" placeholder="输入作者名" value={name} onChange={(event) => setName(event.currentTarget.value)} className="h-10 w-full rounded-md border border-zinc-300 bg-surface px-3 text-sm" />
            <div className="flex justify-end gap-2">
              <button type="button" className={buttonClass} onClick={() => setAdding(false)}>取消</button>
              <button type="submit" disabled={!normalizeAuthorKey(name)} className={buttonClass + " border-accent text-accent disabled:opacity-50"}>关注</button>
            </div>
          </form>
        </Modal>
      ) : null}
      {actions ? (
        <Modal label="关注作者操作" className={modalClass} onClose={() => setActions(null)}>
          <h2 className="break-all text-base font-semibold">{actions}</h2>
          <div className="mt-4 flex flex-wrap gap-2">
            <button type="button" className={buttonClass} onClick={() => {
              const ok = pinFollowedAuthor(uid, actions);
              showToast({ ok, text: ok ? "已设为首位" : "无法设为首位" });
              setActions(null);
            }}>设为首位（置顶）</button>
            <button type="button" className={buttonClass} onClick={() => { setConfirm(actions); setActions(null); }}>取消关注</button>
          </div>
        </Modal>
      ) : null}
      <ConfirmDialog
        open={confirm !== null}
        title="取消关注"
        description={confirm ? "确定取消关注「" + confirm + "」？" : undefined}
        confirmLabel="取消关注"
        cancelLabel="保留关注"
        danger
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          if (confirm) {
            const ok = unfollowAuthor(uid, confirm);
            if (ok && normalizeAuthorKey(confirm) === selectedKey) select("");
            showToast({ ok, text: ok ? "已取消关注 " + confirm : "无法取消关注" });
          }
          setConfirm(null);
        }}
      />
    </div>
  );
}

export default function FollowingPage(props: PageProps) {
  const account = isAccountSession(props.session);
  const uid = account ? String(props.session.user.uid).trim() : "guest";
  return <FollowingShelf key={uid} {...props} uid={uid} account={account} />;
}
