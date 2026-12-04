import { useState } from "react";
import useSWR from "swr";

import { isAuthExpiredError } from "../auth/errors";
import type { Session } from "../auth/session";
import { readJsonStorage, writeJsonStorage } from "../utils/storage";

const CACHE_KEY = "jm_category_cache_v1";

type CategoryData = {
  categories?: unknown[];
  blocks?: { title?: unknown; content?: unknown }[];
};

function normalizeCategories(raw: CategoryData | null) {
  const categories = Array.isArray(raw?.categories) ? raw.categories : [];
  const blocks = (Array.isArray(raw?.blocks) ? raw.blocks : []).flatMap((block) => {
    const title = typeof block?.title === "string" ? block.title : "";
    const content = Array.isArray(block?.content)
      ? [...new Set(block.content.filter((tag): tag is string => typeof tag === "string" && Boolean(tag.trim())))]
      : [];
    return title && content.length ? [{ title, content }] : [];
  });
  return { categories, blocks };
}

export default function HomeCategoryTags({ session, onAuthExpired, onSelect }: {
  session: Session;
  onAuthExpired: () => void;
  onSelect: (tag: string) => void;
}) {
  const [cached] = useState(() => normalizeCategories(readJsonStorage<CategoryData>(CACHE_KEY)));
  const { data, isValidating, error, mutate } = useSWR(
    ["categories", session.cookies],
    async ([, cookies]) => {
      const { invoke } = await import("@tauri-apps/api/core");
      return normalizeCategories(await invoke<CategoryData>("api_categories", { cookies }));
    },
    {
      fallbackData: cached,
      revalidateOnFocus: false,
      shouldRetryOnError: false,
      onSuccess: (result) => writeJsonStorage(CACHE_KEY, result),
      onError: (err) => {
        if (isAuthExpiredError(err)) onAuthExpired();
      },
    },
  );
  const blocks = data?.blocks ?? [];
  if (!blocks.length && !isValidating && !error) return null;

  return (
    <section className="space-y-3 rounded-lg border border-zinc-200 bg-surface p-3" aria-label="分类标签">
      <h2 className="text-sm font-semibold text-zinc-900">分类标签</h2>
      {!blocks.length && isValidating ? <div className="text-xs text-zinc-500">正在加载标签…</div> : null}
      {!blocks.length && error && !isValidating && !isAuthExpiredError(error) ? (
        <button type="button" className="text-xs text-zinc-600 underline" onClick={() => void mutate()}>
          标签加载失败，重试
        </button>
      ) : null}
      {blocks.map(({ title, content }) => (
        <div key={title} className="space-y-2">
          <h3 className="text-xs font-medium text-zinc-600">{title}</h3>
          <div className="flex flex-wrap gap-2">
            {content.map((tag) => (
              <button
                key={tag}
                type="button"
                className="min-h-8 rounded-pill border border-zinc-200 px-3 text-xs text-zinc-800 hover:bg-zinc-50"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onSelect(tag)}
              >
                {tag}
              </button>
            ))}
          </div>
        </div>
      ))}
    </section>
  );
}
