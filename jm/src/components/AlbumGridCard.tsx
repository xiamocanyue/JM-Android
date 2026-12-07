import { Heart } from "lucide-react";
import CoverImage from "./CoverImage";

export default function AlbumGridCard({ aid, title, author, coverUrl, favorited, onOpen }: {
  aid: string;
  title: string;
  author: string | null;
  coverUrl?: string;
  favorited?: boolean;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      className="flex min-w-0 flex-col gap-1.5 text-left"
      onClick={onOpen}
      disabled={!aid}
      title={title}
    >
      <span className="relative block aspect-[3/4] w-full overflow-hidden rounded-xl bg-zinc-100">
        <CoverImage src={coverUrl} alt="" aid={aid} className="h-full w-full object-cover" />
        {favorited ? (
          <span className="absolute left-2 top-2 inline-flex items-center gap-1 rounded-pill bg-black/60 px-2 py-[3px] text-[10px] font-medium text-white backdrop-blur-sm">
            <Heart className="h-3 w-3 fill-rose-400 text-rose-400" aria-hidden="true" />
            已收藏
          </span>
        ) : null}
        <span className="absolute bottom-2 right-2 rounded-pill bg-black/55 px-2 py-[3px] font-mono text-[10px] tracking-wider text-white">
          #{aid || "—"}
        </span>
      </span>
      <span className="line-clamp-2 h-9 text-[13px] font-medium leading-[18px] text-zinc-900">{title}</span>
      {author !== null ? <span className="w-full truncate text-xs leading-4 text-zinc-500">{author || "未知作者"}</span> : null}
    </button>
  );
}
