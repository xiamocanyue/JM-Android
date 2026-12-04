import CoverImage from "./CoverImage";

export default function AlbumGridCard({ aid, title, author, coverUrl, onOpen }: {
  aid: string;
  title: string;
  author: string;
  coverUrl?: string;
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
        <span className="absolute bottom-2 right-2 rounded-pill bg-black/55 px-2 py-[3px] font-mono text-[10px] tracking-wider text-white">
          #{aid || "—"}
        </span>
      </span>
      <span className="line-clamp-2 h-9 text-[13px] font-medium leading-[18px] text-zinc-900">{title}</span>
      <span className="w-full truncate text-xs leading-4 text-zinc-500">{author || "未知作者"}</span>
    </button>
  );
}
