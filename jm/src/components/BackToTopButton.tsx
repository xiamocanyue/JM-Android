import { useEffect, useState } from "react";
import { ArrowUp } from "lucide-react";

export default function BackToTopButton() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const update = () => setVisible(window.scrollY > 600);
    update();
    window.addEventListener("scroll", update, { passive: true });
    return () => window.removeEventListener("scroll", update);
  }, []);

  if (!visible) return null;

  return (
    <button
      type="button"
      aria-label="回到顶部"
      title="回到顶部"
      className="glass fixed bottom-[calc(var(--safe-area-bottom,0px)+5.5rem)] right-[calc(var(--safe-area-right,0px)+1rem)] z-30 flex h-11 w-11 items-center justify-center rounded-full text-zinc-700 shadow-md transition-colors hover:text-zinc-900 md:bottom-[calc(var(--safe-area-bottom,0px)+1.5rem)] md:right-[calc(var(--safe-area-right,0px)+1.5rem)]"
      onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
    >
      <ArrowUp className="h-5 w-5" aria-hidden="true" />
    </button>
  );
}
