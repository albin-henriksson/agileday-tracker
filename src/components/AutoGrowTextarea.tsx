import { forwardRef, useLayoutEffect, useRef, type TextareaHTMLAttributes } from "react";

/**
 * A one-line text field that wraps and grows instead of scrolling sideways, so
 * a long description line can be read and tuned in full. Newlines are typed
 * by the caller's onKeyDown (Enter is usually "submit" / "next line").
 */
export const AutoGrowTextarea = forwardRef<
  HTMLTextAreaElement,
  TextareaHTMLAttributes<HTMLTextAreaElement> & { value: string }
>(function AutoGrowTextarea({ value, className = "", ...props }, forwarded) {
  const local = useRef<HTMLTextAreaElement | null>(null);

  useLayoutEffect(() => {
    const el = local.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);

  return (
    <textarea
      {...props}
      ref={(el) => {
        local.current = el;
        if (typeof forwarded === "function") forwarded(el);
        else if (forwarded) forwarded.current = el;
      }}
      value={value}
      rows={1}
      className={`resize-none overflow-hidden ${className}`}
    />
  );
});
