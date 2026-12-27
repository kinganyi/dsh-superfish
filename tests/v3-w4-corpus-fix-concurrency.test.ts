// @vitest-environment node
// W4 corpus 复审修复 O6：卷可用性探测的并发上限必须跨请求共享，in-flight 必须按 Promise 身份清理。
import { afterEach, expect, it } from 'vitest';
import {
  clearVolumeAvailabilityCache, corpusVolumeProbeStats, refreshVolumeAvailability,
} from '../src/storage/corpus-v3-store.ts';

const root = 'I:\\tmp\\sf-w4-avail-root';
const vols = (prefix: string, n: number, start = 0) => Array.from({ length: n }, (_, i) => ({
  volumeId: `${prefix}-${start + i}`, absPath: `${root}\\${prefix}-${start + i}.sqlite`,
}));
const tick = () => new Promise<void>((r) => setImmediate(r));

afterEach(() => { clearVolumeAvailabilityCache(); });

it('O6 两个并发刷新请求共享全局限流：activeProbes 峰值 ≤3 且每卷只探一次', async () => {
  clearVolumeAvailabilityCache();
  corpusVolumeProbeStats.asyncMaxInFlight = 0;
  let active = 0, peak = 0;
  const calls = new Map<string, number>();
  const probe = async (absPath: string) => {
    active += 1; peak = Math.max(peak, active);
    calls.set(absPath, (calls.get(absPath) ?? 0) + 1);
    await new Promise((r) => setTimeout(r, 10));
    active -= 1;
    return { isFile: () => true };
  };
  const a = vols('conc-a', 5), b = vols('conc-b', 5);
  await Promise.all([refreshVolumeAvailability(root, a, probe), refreshVolumeAvailability(root, b, probe)]);
  expect(peak).toBeLessThanOrEqual(3);
  expect(peak).toBeGreaterThan(0);
  expect([...calls.values()].reduce((n, x) => n + x, 0)).toBe(10);
  expect(corpusVolumeProbeStats.asyncMaxInFlight).toBeLessThanOrEqual(3);

  // 已新鲜缓存不再重复探测
  const before = [...calls.values()].reduce((n, x) => n + x, 0);
  await refreshVolumeAvailability(root, a, probe);
  expect([...calls.values()].reduce((n, x) => n + x, 0)).toBe(before);

  // 同一批卷并发请求：共享 in-flight，不重复探测
  clearVolumeAvailabilityCache();
  const c = vols('conc-c', 4);
  const seen = new Map<string, number>();
  const probe2 = async (p: string) => { seen.set(p, (seen.get(p) ?? 0) + 1); await new Promise((r) => setTimeout(r, 10)); return { isFile: () => true }; };
  await Promise.all([refreshVolumeAvailability(root, c, probe2), refreshVolumeAvailability(root, c, probe2), refreshVolumeAvailability(root, c, probe2)]);
  expect([...seen.values()].reduce((n, x) => n + x, 0)).toBe(4);
});

it('O6 in-flight 身份：clear 后新任务登记同 key，旧任务结束不得误删新 in-flight', async () => {
  clearVolumeAvailabilityCache();
  const v = [{ volumeId: 'same-key', absPath: `${root}\\same-key.sqlite` }];
  let release1!: () => void; const gate1 = new Promise<void>((r) => { release1 = r; });
  let release2!: () => void; const gate2 = new Promise<void>((r) => { release2 = r; });
  let n1 = 0, n2 = 0, n3 = 0;
  const p1 = refreshVolumeAvailability(root, v, async () => { n1 += 1; await gate1; return { isFile: () => true }; });
  await tick();
  clearVolumeAvailabilityCache();
  const p2 = refreshVolumeAvailability(root, v, async () => { n2 += 1; await gate2; return { isFile: () => true }; });
  await tick();
  release1();
  await p1;
  await tick();
  // 若旧任务的 finally 把新任务的 map 项删了，这里会再起一次探测（n3>0）。
  const p3 = refreshVolumeAvailability(root, v, async () => { n3 += 1; return { isFile: () => true }; });
  await tick();
  release2();
  await Promise.all([p2, p3]);
  await tick();
  expect(n1).toBe(1);
  expect(n2).toBe(1);
  expect(n3).toBe(0); // p2 在途时第三个请求应复用它，不再新探测
});
