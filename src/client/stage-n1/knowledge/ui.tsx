import { useEffect, useState } from 'react';
import { SfLoading } from '../../components/SfLoading.tsx';

const marks = {
  graph: 'M8 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0Zm14 4a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM12 19a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM8 7l8 2M6 9l2 7m4 1 5-5',
  layers: 'M12 3 3 8l9 5 9-5zM3 13l9 5 9-5M3 18l9 5 9-5',
  book: 'M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6',
  document: 'M5 3h9l5 5v13H5zM14 3v6h5M9 13h6m-6 4h5',
  bookmark: 'M6 3h12v18l-6-4-6 4z',
  memory: 'M10 4q0 8 8 9-8 1-8 9-1-8-8-9 7-1 8-9ZM19 2v6m-3-3h6',
  skill: 'm12 3 10 9-10 9L2 12zM12 8v8m-4-4h8',
  arrow: 'M5 19 19 5M6 5h13v13',
  locate: 'M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0ZM12 1v5m0 12v5M1 12h5m12 0h5M11 12h2',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  edit: 'm4 16 13-13 4 4L8 20l-5 1zM14 6l4 4',
  trash: 'M3 6h18M5 6l1 15h12l1-15M9 6V3h6v3m-5 4v7m4-7v7',
  close: 'M5 5l14 14M5 19 19 5',
  label: 'M3 4h9l9 9-8 8-10-10zM8 8h.2',
  session: 'M3 4h18v13H9l-6 4zM7 9h10m-10 4h7',
  review: 'M20 11v8H4V4h10M9 10l3 3 9-10',
  link: 'M10 14l4-4M9 8l3-3a5 5 0 0 1 7 7l-3 3m-1 1-3 3a5 5 0 0 1-7-7l3-3',
};

export function Icon({ name }: { name: keyof typeof marks }) {
  return <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none"
    stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d={marks[name]} /></svg>;
}

// A response belongs to exactly one request. Never display a previous entry while loading another.
export function useRead<T>(request: (() => Promise<T>) | null, delay = 0, keepWhileRefreshing = false) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ request: typeof request; revision: number; data?: T; failed?: boolean }>();
  useEffect(() => {
    if (!request) return;
    let active = true;
    const run = async () => {
      try {
        const data = await request();
        if (active) setResult({ request, revision, data });
      } catch {
        if (active) setResult({ request, revision, failed: true });
      }
    };
    const timer = delay ? window.setTimeout(run, delay) : undefined;
    if (!delay) void run();
    return () => { active = false; window.clearTimeout(timer); };
  }, [request, revision, delay]);
  const current = result?.request === request && (result.revision === revision || (keepWhileRefreshing && result.data !== undefined)) ? result : undefined;
  return {
    data: current?.data, failed: current?.failed,
    retry: () => setRevision(n => n + 1),
    replace: (data: T) => setResult({ request, revision, data }),
  };
}

export function ReadState({ failed, retry, label }: { failed?: boolean; retry: () => void; label: string }) {
  return failed ? <div className="n1k-state" role="alert">{label}加载失败，请检查连接。
    <button type="button" onClick={retry}>重试</button></div>
    : <div className="n1k-state"><SfLoading variant="block" scene="memory" rotateTips label={`正在加载${label}…`} /></div>;
}
