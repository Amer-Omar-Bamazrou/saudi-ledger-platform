/**
 * 🔴 19B exit (walk defect 3) — a table wider than its frame SAYS so.
 *
 * On a phone, tables scrolled inside their frame with nothing to show it: the frame's edge cut a figure mid-number
 * ("150.00" where 1,150.00 stood) and read as the figure. This frame measures itself: when its content is wider than
 * it, the side that hides columns fades, and a line under it says to scroll. Both follow the scroll position and the
 * reading direction (in Arabic the hidden columns start on the left), and both go when everything fits.
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useLanguage } from "@/contexts/LanguageContext";

type Hidden = { left: boolean; right: boolean };

function hiddenSides(el: HTMLElement): Hidden {
  const max = el.scrollWidth - el.clientWidth;
  if (max <= 1) return { left: false, right: false };
  const rtl = getComputedStyle(el).direction === "rtl";
  // scrollLeft runs 0 → max left-to-right, and 0 → −max right-to-left (the content starts at the right)
  const fromStart = Math.abs(el.scrollLeft);
  const atStart = fromStart <= 1;
  const atEnd = max - fromStart <= 1;
  return rtl ? { right: !atStart, left: !atEnd } : { left: !atStart, right: !atEnd };
}

export function ScrollFrame({ children, className = "", testId }: { children: ReactNode; className?: string; testId?: string }) {
  const { t } = useLanguage();
  const ref = useRef<HTMLDivElement>(null);
  const [hidden, setHidden] = useState<Hidden>({ left: false, right: false });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const next = hiddenSides(el);
      setHidden((h) => (h.left === next.left && h.right === next.right ? h : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    for (const child of Array.from(el.children)) ro.observe(child);
    el.addEventListener("scroll", measure, { passive: true });
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", measure);
    };
  }, []);

  const wider = hidden.left || hidden.right;
  return (
    <div data-testid={testId}>
      <div className="relative">
        <div ref={ref} className={`overflow-x-auto ${className}`} data-wider={wider ? "true" : "false"}>
          {children}
        </div>
        {hidden.left && <div aria-hidden className="pointer-events-none absolute inset-y-0 left-0 w-8 bg-linear-to-r from-card to-transparent" />}
        {hidden.right && <div aria-hidden className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-linear-to-l from-card to-transparent" />}
      </div>
      {wider && (
        <p className="pt-1 text-[11px] text-muted-foreground" data-testid="scroll-cue">
          {t("Scroll sideways for more columns", "اسحب جانبياً لرؤية بقية الأعمدة")}
        </p>
      )}
    </div>
  );
}
