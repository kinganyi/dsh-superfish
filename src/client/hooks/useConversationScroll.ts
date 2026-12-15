import { useLayoutEffect, useRef, useState } from "react";

// Polling returns a rolling window. Use message identity rather than the list
// length so that a new message still counts when the oldest item drops off.
export function useConversationScroll<T>(roomId: string, threadId: string, messages: readonly T[], id: (message: T) => string) {
  const list = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const last = useRef<string | undefined>(undefined);
  const [unread, setUnread] = useState<number | null>(null);

  function jump() {
    pinned.current = true;
    setUnread(null);
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }
  function onScroll() {
    const el = list.current;
    if (!el) return;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 28;
    setUnread(count => pinned.current ? null : count ?? 0);
  }
  useLayoutEffect(() => {
    jump();
    last.current = undefined;
  }, [roomId, threadId]);
  useLayoutEffect(() => {
    const newest = messages.length ? id(messages[messages.length - 1]!) : undefined;
    if (newest === last.current) return;
    if (pinned.current) jump();
    else if (newest) {
      const index = messages.findIndex(m => id(m) === last.current);
      setUnread(count => (count ?? 0) + messages.length - index - 1);
    }
    last.current = newest;
  }, [messages, id]);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el || typeof ResizeObserver !== "function") return;
    // The bottom follows late image loads and the composer growing/shrinking.
    const observer = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
      else if (el.scrollHeight <= el.clientHeight) jump();
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, []);
  return { list, onScroll, jump, unread };
}
