import { LayoutGrid, List } from "lucide-react";

type ListViewToggleProps = {
  value: "list" | "card";
  onChange: (next: "list" | "card") => void;
};

export default function ListViewToggle(props: ListViewToggleProps) {
  const isCard = props.value === "card";
  const Icon = isCard ? LayoutGrid : List;
  return (
    <button
      type="button"
      className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-pill border border-zinc-200 bg-surface text-zinc-600 transition-colors hover:text-zinc-900"
      aria-label={isCard ? "当前卡片视图，点击切换列表" : "当前列表视图，点击切换卡片"}
      title={isCard ? "切换为列表视图" : "切换为卡片视图"}
      onClick={() => props.onChange(isCard ? "list" : "card")}
    >
      <Icon className="h-4 w-4" aria-hidden="true" />
    </button>
  );
}
