import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  createAmbientActionScheduler,
  createImageVisualSource,
  createSceneTransitionController,
  createSceneVisualSource,
  createVideoVisualSource,
  normalizePresenceLayerSpec,
  type AmbientSchedulerState,
  type PresenceLayerSpec,
  type SceneTransitionEvent,
  type SceneVisualSource,
  type TimerHandle,
} from '../src/client/stage-n1/presence/index.ts';

// ---------------------------------------------------------------------------
// 测试脚手架：手动推进的假时钟、可精确控制完成时机的假源、假 DOM 元素
// ---------------------------------------------------------------------------

interface ClockTask {
  id: number;
  at: number;
  fn: () => void;
  cleared: boolean;
}

interface FakeClock {
  setTimer(callback: () => void, ms: number): TimerHandle;
  clearTimer(handle: TimerHandle): void;
  advance(ms: number): void;
  pending(): number;
  now(): number;
}

function createClock(): FakeClock {
  let now = 0;
  let seq = 0;
  const tasks: ClockTask[] = [];
  return {
    setTimer(callback: () => void, ms: number): TimerHandle {
      seq += 1;
      const task: ClockTask = { id: seq, at: now + ms, fn: callback, cleared: false };
      tasks.push(task);
      return task.id;
    },
    clearTimer(handle: TimerHandle): void {
      const task = tasks.find(item => item.id === handle);
      if (task) task.cleared = true;
    },
    advance(ms: number): void {
      const target = now + ms;
      for (;;) {
        let next: ClockTask | undefined;
        for (const task of tasks) {
          if (task.cleared || task.at > target) continue;
          if (!next || task.at < next.at || (task.at === next.at && task.id < next.id)) next = task;
        }
        if (!next) break;
        next.cleared = true;
        now = next.at;
        next.fn();
      }
      now = target;
    },
    pending(): number {
      return tasks.filter(task => !task.cleared).length;
    },
    now(): number {
      return now;
    },
  };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

interface FakeSource {
  source: SceneVisualSource;
  resolve: () => void;
  reject: (reason?: unknown) => void;
  prepareCount: () => number;
  presentedCount: () => number;
  disposeCount: () => number;
}

function createFakeSource(url: string, options: { durationMs?: number } = {}): FakeSource {
  let resolveFn!: () => void;
  let rejectFn!: (reason?: unknown) => void;
  const presented = new Promise<void>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  let prepares = 0;
  let presentedCalls = 0;
  let disposes = 0;
  const base: SceneVisualSource = {
    url,
    prepare() {
      prepares += 1;
    },
    whenPresented() {
      presentedCalls += 1;
      return presented;
    },
    dispose() {
      disposes += 1;
    },
  };
  const source: SceneVisualSource = options.durationMs === undefined
    ? base
    : { ...base, durationMs: options.durationMs };
  return {
    source,
    resolve: () => { resolveFn(); },
    reject: (reason?: unknown) => { rejectFn(reason ?? new Error('过渡源失败')); },
    prepareCount: () => prepares,
    presentedCount: () => presentedCalls,
    disposeCount: () => disposes,
  };
}

class FakeElement {
  tagName: string;
  src = '';
  decoding = '';
  complete = false;
  naturalWidth = 0;
  muted = false;
  playsInline = false;
  preload = '';
  loop = false;
  readyState = 0;
  attributes = new Map<string, string>();
  listeners = new Map<string, Set<() => void>>();
  decodeImpl?: () => Promise<void>;
  decode?: () => Promise<void>;
  playImpl?: () => Promise<void>;
  frameCallback?: () => void;
  cancelCount = 0;
  loadCount = 0;
  requestVideoFrameCallback?: (callback: () => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;

  constructor(tagName: string) {
    this.tagName = tagName;
    this.decode = () => {
      if (!this.decodeImpl) return Promise.reject(new Error('decode unavailable'));
      return this.decodeImpl();
    };
    this.requestVideoFrameCallback = (callback: () => void): number => {
      this.frameCallback = callback;
      return 7;
    };
    this.cancelVideoFrameCallback = (): void => {
      this.cancelCount += 1;
      this.frameCallback = undefined;
    };
  }

  addEventListener(type: string, listener: () => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const listener of [...set]) listener();
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === 'src') this.src = '';
  }

  play(): Promise<void> {
    if (this.playImpl) return this.playImpl();
    return Promise.resolve();
  }

  load(): void {
    this.loadCount += 1;
  }
}

function createFakeDocument(options: { jsdom?: boolean } = {}): { doc: Document; created: FakeElement[] } {
  const created: FakeElement[] = [];
  const doc = {
    defaultView: {
      navigator: {
        userAgent: options.jsdom ? 'Mozilla/5.0 jsdom/24.0' : 'Mozilla/5.0 (Windows NT 10.0)',
      },
    },
    createElement(tag: string): FakeElement {
      const element = new FakeElement(tag);
      created.push(element);
      return element;
    },
  };
  return { doc: doc as unknown as Document, created };
}

// ---------------------------------------------------------------------------
// 规格 2：4 拍过渡状态机
// ---------------------------------------------------------------------------

describe('createSceneTransitionController · 四拍镜头过渡状态机', () => {
  it('a) 正常四拍：leaving → start → swap → enter → fade → done，目标未呈现前绝不 fade', async () => {
    const clock = createClock();
    const events: SceneTransitionEvent[] = [];
    const transition = createFakeSource('https://example.test/curtain.mp4', { durationMs: 2000 });
    const target = createFakeSource('https://example.test/target.png');
    let createdTransition = 0;
    let createdTarget = 0;
    const controller = createSceneTransitionController({
      initialScene: 'home',
      routes: {
        stage: {
          createSource: () => { createdTransition += 1; return transition.source; },
          createTargetSource: () => { createdTarget += 1; return target.source; },
        },
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onEvent: event => events.push(event),
    });

    expect(controller.getState()).toBe('idle');
    expect(controller.getCurrentScene()).toBe('home');
    expect(controller.go('stage')).toBe(true);
    expect(events.map(event => event.type)).toEqual(['leaving']);
    expect(events[0]).toMatchObject({ from: 'home', to: 'stage' });
    expect(createdTransition).toBe(1);
    expect(transition.prepareCount()).toBe(1);
    expect(transition.presentedCount()).toBe(1);
    expect(controller.getState()).toBe('leaving');

    clock.advance(50);
    transition.resolve();
    await flushMicrotasks();
    expect(events.map(event => event.type)).toEqual(['leaving', 'start']);
    expect(events[1]).toMatchObject({ from: 'home', to: 'stage' });
    expect(controller.getState()).toBe('active');

    clock.advance(150); // t = 200，swapMs
    expect(events.map(event => event.type)).toEqual(['leaving', 'start', 'swap']);
    expect(controller.getCurrentScene()).toBe('stage');

    clock.advance(800); // t = 1000，enterMs
    expect(events.map(event => event.type)).toEqual(['leaving', 'start', 'swap', 'enter']);
    expect(createdTarget).toBe(0);

    clock.advance(1000); // t = 2000，handoffMs
    expect(createdTarget).toBe(1);
    expect(target.prepareCount()).toBe(1);
    expect(target.presentedCount()).toBe(1);
    expect(controller.getState()).toBe('handoff');

    // 目标源未 whenPresented 完成前，即使继续推进计时也绝不 fade
    clock.advance(3999);
    await flushMicrotasks();
    expect(events.map(event => event.type)).toEqual(['leaving', 'start', 'swap', 'enter']);

    target.resolve();
    await flushMicrotasks();
    expect(events.map(event => event.type)).toEqual(['leaving', 'start', 'swap', 'enter', 'fade', 'done']);
    expect(events[4]).toMatchObject({ from: 'home', to: 'stage' });
    expect(events[5]).toMatchObject({ from: 'home', to: 'stage' });
    expect(controller.getState()).toBe('idle');
    expect(controller.getCurrentScene()).toBe('stage');
    expect(transition.disposeCount()).toBe(1);
    expect(target.disposeCount()).toBe(1);
    expect(clock.pending()).toBe(0);
  });

  it('b) 过渡源永不 resolve：enterMs 保底仍发 enter，handoff 超时 fallback 后强制落地发 done', async () => {
    const clock = createClock();
    const events: SceneTransitionEvent[] = [];
    const errors: unknown[] = [];
    const transition = createFakeSource('https://example.test/never.mp4');
    const target = createFakeSource('https://example.test/target.png');
    const controller = createSceneTransitionController({
      initialScene: 'a',
      swapMs: 200,
      enterMs: 1000,
      handoffMs: 2000,
      handoffTimeoutMs: 4000,
      routes: {
        b: { createSource: () => transition.source, createTargetSource: () => target.source },
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onEvent: event => events.push(event),
      onError: error => errors.push(error),
    });

    controller.go('b');
    clock.advance(199);
    expect(events.map(event => event.type)).toEqual(['leaving']);
    clock.advance(1);
    expect(events.map(event => event.type)).toEqual(['leaving', 'swap']);
    clock.advance(800); // t = 1000
    expect(events.map(event => event.type)).toEqual(['leaving', 'swap', 'enter']);
    expect(controller.getState()).toBe('active');

    clock.advance(1000); // t = 2000，进入交接
    expect(controller.getState()).toBe('handoff');
    expect(target.prepareCount()).toBe(1);
    expect(target.presentedCount()).toBe(1);

    clock.advance(3999); // t = 5999，未超时
    await flushMicrotasks();
    expect(events.map(event => event.type)).toEqual(['leaving', 'swap', 'enter']);

    clock.advance(1); // t = 6000，交接超时
    expect(events.map(event => event.type)).toEqual(['leaving', 'swap', 'enter', 'fallback', 'done']);
    expect(events[3]).toMatchObject({ type: 'fallback', reason: 'handoff-timeout', from: 'a', to: 'b' });
    expect(errors).toEqual([]);
    expect(controller.getState()).toBe('idle');
    expect(controller.getCurrentScene()).toBe('b');
    expect(transition.disposeCount()).toBe(1);
    expect(target.disposeCount()).toBe(1);
    expect(clock.pending()).toBe(0);

    // 过期 Promise 与已结束过渡不得再产生事件
    transition.resolve();
    target.resolve();
    await flushMicrotasks();
    expect(events.map(event => event.type)).toEqual(['leaving', 'swap', 'enter', 'fallback', 'done']);
  });

  it('c) reducedMotion 或无该路线：direct 原子直通，不发过渡动画事件', () => {
    const clock = createClock();
    const events: SceneTransitionEvent[] = [];
    let factoryCalls = 0;
    let reduced = true;
    const controller = createSceneTransitionController({
      initialScene: 'a',
      reducedMotion: () => reduced,
      routes: {
        b: {
          createSource: () => {
            factoryCalls += 1;
            return createFakeSource('https://example.test/b.png').source;
          },
        },
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onEvent: event => events.push(event),
    });

    expect(controller.go('b')).toBe(true);
    expect(events).toEqual([{ type: 'direct', from: 'a', to: 'b' }]);
    expect(factoryCalls).toBe(0);
    expect(controller.getState()).toBe('idle');
    expect(controller.getCurrentScene()).toBe('b');

    reduced = false;
    expect(controller.go('missing-route')).toBe(true);
    expect(events.map(event => event.type)).toEqual(['direct', 'direct']);
    expect(events[1]).toMatchObject({ from: 'b', to: 'missing-route' });
    expect(factoryCalls).toBe(0);
    expect(clock.pending()).toBe(0);

    const staticEvents: SceneTransitionEvent[] = [];
    const staticController = createSceneTransitionController({
      initialScene: 'x',
      reducedMotion: true,
      routes: { y: { createSource: () => createFakeSource('https://example.test/y.png').source } },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onEvent: event => staticEvents.push(event),
    });
    expect(staticController.go('y')).toBe(true);
    expect(staticEvents).toEqual([{ type: 'direct', from: 'x', to: 'y' }]);
    expect(staticController.getState()).toBe('idle');
  });

  it('d) 防重入与 queueNext：进行中默认拒绝，只保留最新 1 个后续目标并在 done 后接续', async () => {
    const clock = createClock();
    const events: SceneTransitionEvent[] = [];
    const bTransition = createFakeSource('https://example.test/b.png');
    const eTransition = createFakeSource('https://example.test/e.png');
    let cCreated = 0;
    let dCreated = 0;
    const controller = createSceneTransitionController({
      initialScene: 'a',
      swapMs: 100,
      enterMs: 300,
      handoffMs: 500,
      handoffTimeoutMs: 2000,
      routes: {
        b: { createSource: () => bTransition.source },
        c: { createSource: () => { cCreated += 1; return createFakeSource('https://example.test/c.png').source; } },
        d: { createSource: () => { dCreated += 1; return createFakeSource('https://example.test/d.png').source; } },
        e: { createSource: () => eTransition.source },
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onEvent: event => events.push(event),
    });

    expect(controller.go('b')).toBe(true);
    bTransition.resolve();
    await flushMicrotasks();

    // 进行中默认拒绝且不影响当前过渡
    expect(controller.go('c')).toBe(false);
    // 开启 queueNext 后接受，且只保留最新 1 个（d 被 e 覆盖）
    expect(controller.go('d', { queueNext: true })).toBe(true);
    expect(controller.go('e', { queueNext: true })).toBe(true);
    expect(controller.getState()).toBe('active');

    clock.advance(100); // t = 100 swap
    clock.advance(200); // t = 300 enter
    clock.advance(200); // t = 500 handoff，无目标源立即 fade+done，随后接续 e
    expect(events.slice(0, 7).map(event => `${event.type}:${event.from ?? 'null'}->${event.to}`)).toEqual([
      'leaving:a->b',
      'start:a->b',
      'swap:a->b',
      'enter:a->b',
      'fade:a->b',
      'done:a->b',
      'leaving:b->e',
    ]);
    expect(cCreated).toBe(0);
    expect(dCreated).toBe(0);

    eTransition.resolve();
    await flushMicrotasks();
    clock.advance(100);
    clock.advance(200);
    clock.advance(200);
    expect(events.slice(6).map(event => event.type)).toEqual(['leaving', 'start', 'swap', 'enter', 'fade', 'done']);
    expect(events.slice(6).every(event => event.from === 'b' && event.to === 'e')).toBe(true);
    expect(controller.getState()).toBe('idle');
    expect(controller.getCurrentScene()).toBe('e');
    expect(clock.pending()).toBe(0);
  });

  it('e) 过渡源 reject：先落地目标 done，再回调 onError', async () => {
    const clock = createClock();
    const events: SceneTransitionEvent[] = [];
    const timeline: string[] = [];
    const transition = createFakeSource('https://example.test/broken.png');
    const target = createFakeSource('https://example.test/target.png');
    let targetCreated = 0;
    const failure = new Error('decode failed');
    const errors: Array<{ error: unknown; context: unknown }> = [];
    const controller = createSceneTransitionController({
      initialScene: 'a',
      routes: {
        b: {
          createSource: () => transition.source,
          createTargetSource: () => { targetCreated += 1; return target.source; },
        },
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onEvent: event => {
        events.push(event);
        timeline.push(`event:${event.type}`);
      },
      onError: (error, context) => {
        errors.push({ error, context });
        timeline.push('onError');
      },
    });

    controller.go('b');
    transition.reject(failure);
    await flushMicrotasks();

    expect(events.map(event => event.type)).toEqual(['leaving', 'enter', 'fallback', 'done']);
    expect(events[2]).toMatchObject({ type: 'fallback', reason: 'error', from: 'a', to: 'b' });
    expect(timeline.indexOf('event:done')).toBeGreaterThan(-1);
    expect(timeline.indexOf('event:done')).toBeLessThan(timeline.indexOf('onError'));
    expect(errors).toHaveLength(1);
    expect(errors[0]?.error).toBe(failure);
    expect(errors[0]?.context).toEqual({ from: 'a', to: 'b' });
    expect(events.filter(event => event.type === 'fade')).toHaveLength(0);
    expect(events.filter(event => event.type === 'done')).toHaveLength(1);
    expect(targetCreated).toBe(0);
    expect(controller.getState()).toBe('idle');
    expect(controller.getCurrentScene()).toBe('b');
    expect(transition.disposeCount()).toBe(1);
    expect(clock.pending()).toBe(0);
  });

  it('e2) 过渡源 prepare 抛错同样落地目标并回调 onError，且不再调用 whenPresented', () => {
    const clock = createClock();
    const events: SceneTransitionEvent[] = [];
    const timeline: string[] = [];
    const boom = new Error('prepare boom');
    let presentedCalls = 0;
    let disposes = 0;
    const brokenSource: SceneVisualSource = {
      url: 'https://example.test/boom.png',
      prepare() {
        throw boom;
      },
      whenPresented() {
        presentedCalls += 1;
        return Promise.resolve();
      },
      dispose() {
        disposes += 1;
      },
    };
    const errors: unknown[] = [];
    const controller = createSceneTransitionController({
      initialScene: 'a',
      routes: { b: { createSource: () => brokenSource } },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onEvent: event => {
        events.push(event);
        timeline.push(`event:${event.type}`);
      },
      onError: error => {
        errors.push(error);
        timeline.push('onError');
      },
    });

    expect(controller.go('b')).toBe(true);
    expect(events.map(event => event.type)).toEqual(['leaving', 'enter', 'fallback', 'done']);
    expect(events[2]).toMatchObject({ type: 'fallback', reason: 'error' });
    expect(timeline.indexOf('event:done')).toBeLessThan(timeline.indexOf('onError'));
    expect(errors).toEqual([boom]);
    expect(presentedCalls).toBe(0);
    expect(disposes).toBe(1);
    expect(controller.getState()).toBe('idle');
    expect(controller.getCurrentScene()).toBe('b');
    expect(clock.pending()).toBe(0);
  });

  it('e3) 目标源 reject：同样补 fallback 与 done 后回调 onError', async () => {
    const clock = createClock();
    const events: SceneTransitionEvent[] = [];
    const timeline: string[] = [];
    const transition = createFakeSource('https://example.test/ok.png');
    const target = createFakeSource('https://example.test/target-broken.png');
    const failure = new Error('target failed');
    const errors: unknown[] = [];
    const controller = createSceneTransitionController({
      initialScene: 'a',
      swapMs: 100,
      enterMs: 200,
      handoffMs: 300,
      handoffTimeoutMs: 1000,
      routes: {
        b: { createSource: () => transition.source, createTargetSource: () => target.source },
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onEvent: event => {
        events.push(event);
        timeline.push(`event:${event.type}`);
      },
      onError: error => {
        errors.push(error);
        timeline.push('onError');
      },
    });

    controller.go('b');
    transition.resolve();
    await flushMicrotasks();
    clock.advance(300); // 到达 handoff
    expect(controller.getState()).toBe('handoff');
    expect(target.prepareCount()).toBe(1);

    target.reject(failure);
    await flushMicrotasks();
    expect(events.map(event => event.type)).toEqual(['leaving', 'start', 'swap', 'enter', 'fallback', 'done']);
    expect(events[4]).toMatchObject({ type: 'fallback', reason: 'error', from: 'a', to: 'b' });
    expect(timeline.indexOf('event:done')).toBeLessThan(timeline.indexOf('onError'));
    expect(errors).toEqual([failure]);
    expect(controller.getState()).toBe('idle');
    expect(controller.getCurrentScene()).toBe('b');
    expect(transition.disposeCount()).toBe(1);
    expect(target.disposeCount()).toBe(1);
    expect(clock.pending()).toBe(0);
  });

  it('e4) 错误落地后仍按序接续排队的最新目标', async () => {
    const clock = createClock();
    const events: SceneTransitionEvent[] = [];
    const timeline: string[] = [];
    const failing = createFakeSource('https://example.test/fail.png');
    const next = createFakeSource('https://example.test/next.png');
    const controller = createSceneTransitionController({
      initialScene: 'a',
      swapMs: 100,
      enterMs: 200,
      handoffMs: 300,
      handoffTimeoutMs: 500,
      routes: {
        b: { createSource: () => failing.source },
        c: { createSource: () => next.source },
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onEvent: event => {
        events.push(event);
        timeline.push(`event:${event.type}`);
      },
      onError: () => {
        timeline.push('onError');
      },
    });

    controller.go('b');
    expect(controller.go('c', { queueNext: true })).toBe(true);
    failing.reject(new Error('boom'));
    await flushMicrotasks();

    expect(events.map(event => event.type)).toEqual(['leaving', 'enter', 'fallback', 'done', 'leaving']);
    expect(events[4]).toMatchObject({ from: 'b', to: 'c' });
    expect(timeline.indexOf('event:done')).toBeLessThan(timeline.indexOf('onError'));
    expect(timeline.indexOf('onError')).toBeLessThan(timeline.lastIndexOf('event:leaving'));

    next.resolve();
    await flushMicrotasks();
    clock.advance(300);
    expect(events.map(event => event.type)).toEqual([
      'leaving', 'enter', 'fallback', 'done',
      'leaving', 'start', 'swap', 'enter', 'fade', 'done',
    ]);
    expect(controller.getState()).toBe('idle');
    expect(controller.getCurrentScene()).toBe('c');
    expect(clock.pending()).toBe(0);
  });

  it('f) interrupt：清理全部计时器与源、复位 idle、不伪造 done、不启动排队目标', async () => {
    const clock = createClock();
    const events: SceneTransitionEvent[] = [];
    const bTransition = createFakeSource('https://example.test/b.png');
    const bTarget = createFakeSource('https://example.test/b-target.png');
    const cSource = createFakeSource('https://example.test/c.png');
    const controller = createSceneTransitionController({
      initialScene: 'a',
      routes: {
        b: { createSource: () => bTransition.source, createTargetSource: () => bTarget.source },
        c: { createSource: () => cSource.source },
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onEvent: event => events.push(event),
    });

    controller.go('b');
    controller.go('c', { queueNext: true });
    expect(events.map(event => event.type)).toEqual(['leaving']);

    controller.interrupt();
    expect(controller.getState()).toBe('idle');
    expect(controller.getCurrentScene()).toBe('a');
    expect(bTransition.disposeCount()).toBe(1);
    expect(clock.pending()).toBe(0);

    // 过期 Promise 与假时钟继续推进都不得再发事件
    bTransition.resolve();
    bTarget.resolve();
    await flushMicrotasks();
    clock.advance(20000);
    await flushMicrotasks();
    expect(events.map(event => event.type)).toEqual(['leaving']);
    expect(events.filter(event => event.type === 'done')).toHaveLength(0);
    expect(cSource.prepareCount()).toBe(0);
    expect(bTarget.prepareCount()).toBe(0);
    expect(controller.getState()).toBe('idle');
    expect(controller.getCurrentScene()).toBe('a');
  });

  it('f2) 交接后 interrupt：忽略迟到的目标呈现，绝不补发 fade 或 done', async () => {
    const clock = createClock();
    const events: SceneTransitionEvent[] = [];
    const transition = createFakeSource('https://example.test/ok.png');
    const target = createFakeSource('https://example.test/target.png');
    const controller = createSceneTransitionController({
      initialScene: 'a',
      swapMs: 100,
      enterMs: 200,
      handoffMs: 300,
      handoffTimeoutMs: 2000,
      routes: {
        b: { createSource: () => transition.source, createTargetSource: () => target.source },
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onEvent: event => events.push(event),
    });

    controller.go('b');
    transition.resolve();
    await flushMicrotasks();
    clock.advance(300);
    expect(controller.getState()).toBe('handoff');
    expect(target.presentedCount()).toBe(1);

    controller.interrupt();
    expect(controller.getState()).toBe('idle');
    expect(transition.disposeCount()).toBe(1);
    expect(target.disposeCount()).toBe(1);
    expect(clock.pending()).toBe(0);

    target.resolve();
    await flushMicrotasks();
    clock.advance(10000);
    expect(events.map(event => event.type)).toEqual(['leaving', 'start', 'swap', 'enter']);
    expect(events.filter(event => event.type === 'fade')).toHaveLength(0);
    expect(events.filter(event => event.type === 'done')).toHaveLength(0);
    expect(controller.getCurrentScene()).toBe('b');
  });

  it('notifyVisualEnding 提前交接：目标就绪前不发 fade，补齐 swap/enter 后依次 fade/done', async () => {
    const clock = createClock();
    const events: SceneTransitionEvent[] = [];
    const transition = createFakeSource('https://example.test/curtain.png');
    const target = createFakeSource('https://example.test/target.png');
    let targetCreated = 0;
    const controller = createSceneTransitionController({
      initialScene: 'a',
      swapMs: 200,
      enterMs: 1000,
      handoffMs: 2000,
      handoffTimeoutMs: 4000,
      routes: {
        b: {
          createSource: () => transition.source,
          createTargetSource: () => { targetCreated += 1; return target.source; },
        },
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onEvent: event => events.push(event),
    });

    controller.go('b');
    clock.advance(50);
    transition.resolve();
    await flushMicrotasks();
    expect(events.map(event => event.type)).toEqual(['leaving', 'start']);

    clock.advance(100); // t = 150，尚未到 swapMs
    controller.notifyVisualEnding();
    expect(targetCreated).toBe(1);
    expect(target.prepareCount()).toBe(1);
    expect(controller.getState()).toBe('handoff');
    expect(events.map(event => event.type)).toEqual(['leaving', 'start']);

    // 重复通知无效
    controller.notifyVisualEnding();
    expect(targetCreated).toBe(1);
    expect(target.presentedCount()).toBe(1);

    target.resolve();
    await flushMicrotasks();
    expect(events.map(event => event.type)).toEqual(['leaving', 'start', 'swap', 'enter', 'fade', 'done']);
    expect(controller.getState()).toBe('idle');
    expect(controller.getCurrentScene()).toBe('b');
    expect(clock.pending()).toBe(0);

    // 空闲时通知为无操作
    controller.notifyVisualEnding();
    expect(events.map(event => event.type)).toEqual(['leaving', 'start', 'swap', 'enter', 'fade', 'done']);
  });

  it('notifyVisualEnding 后的交接超时从交接时刻起算', () => {
    const clock = createClock();
    const events: SceneTransitionEvent[] = [];
    const target = createFakeSource('https://example.test/never-target.png');
    const controller = createSceneTransitionController({
      initialScene: 'a',
      swapMs: 200,
      enterMs: 1000,
      handoffMs: 5000,
      handoffTimeoutMs: 1000,
      routes: {
        b: {
          createSource: () => createFakeSource('https://example.test/curtain.png').source,
          createTargetSource: () => target.source,
        },
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onEvent: event => events.push(event),
    });

    controller.go('b');
    clock.advance(100);
    controller.notifyVisualEnding(); // t = 100 进入交接，超时点应为 1100
    expect(controller.getState()).toBe('handoff');
    clock.advance(999);
    expect(events.map(event => event.type)).toEqual(['leaving', 'swap', 'enter']);
    clock.advance(1); // t = 1100
    expect(events.map(event => event.type)).toEqual(['leaving', 'swap', 'enter', 'fallback', 'done']);
    expect(events[3]).toMatchObject({ type: 'fallback', reason: 'handoff-timeout' });
    expect(controller.getState()).toBe('idle');
    expect(controller.getCurrentScene()).toBe('b');
    expect(clock.pending()).toBe(0);
  });

  it('swapMs 会按过渡源时长收紧为 min(swapMs, durationMs * 0.15)', () => {
    const clock = createClock();
    const events: SceneTransitionEvent[] = [];
    const transition = createFakeSource('https://example.test/motion.mp4', { durationMs: 1000 });
    const controller = createSceneTransitionController({
      initialScene: 'a',
      swapMs: 200,
      enterMs: 600,
      handoffMs: 900,
      routes: { b: { createSource: () => transition.source } },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onEvent: event => events.push(event),
    });

    controller.go('b');
    clock.advance(149);
    expect(events.map(event => event.type)).toEqual(['leaving']);
    clock.advance(1); // 1000 * 0.15 = 150
    expect(events.map(event => event.type)).toEqual(['leaving', 'swap']);
    clock.advance(450); // t = 600
    expect(events.map(event => event.type)).toEqual(['leaving', 'swap', 'enter']);
    clock.advance(300); // t = 900 handoff，无目标源立即收尾
    expect(events.map(event => event.type)).toEqual(['leaving', 'swap', 'enter', 'fade', 'done']);
    expect(controller.getState()).toBe('idle');
    expect(clock.pending()).toBe(0);
  });

  it('默认节拍：swap 200ms、enter 1000ms、handoff 2000ms、handoff 超时 4000ms', () => {
    const clock = createClock();
    const events: SceneTransitionEvent[] = [];
    const target = createFakeSource('https://example.test/target.png');
    let targetCreated = 0;
    const controller = createSceneTransitionController({
      initialScene: 'a',
      routes: {
        b: {
          createSource: () => createFakeSource('https://example.test/curtain.png').source,
          createTargetSource: () => { targetCreated += 1; return target.source; },
        },
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onEvent: event => events.push(event),
    });

    controller.go('b');
    clock.advance(199);
    expect(events.map(event => event.type)).toEqual(['leaving']);
    clock.advance(1);
    expect(events.map(event => event.type)).toEqual(['leaving', 'swap']);
    clock.advance(799);
    expect(events.map(event => event.type)).toEqual(['leaving', 'swap']);
    clock.advance(1);
    expect(events.map(event => event.type)).toEqual(['leaving', 'swap', 'enter']);
    clock.advance(999);
    expect(targetCreated).toBe(0);
    clock.advance(1);
    expect(targetCreated).toBe(1);
    expect(controller.getState()).toBe('handoff');
    clock.advance(3999);
    expect(events.map(event => event.type)).toEqual(['leaving', 'swap', 'enter']);
    clock.advance(1);
    expect(events.map(event => event.type)).toEqual(['leaving', 'swap', 'enter', 'fallback', 'done']);
    expect(controller.getState()).toBe('idle');
    expect(controller.getCurrentScene()).toBe('b');
    expect(clock.pending()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 规格 1：浏览器图层源工厂
// ---------------------------------------------------------------------------

describe('SceneVisualSource · 浏览器图层源工厂', () => {
  it('静态图层源：优先 decode 结算，缺少 decode 时退回 load，且只 resolve 一次', async () => {
    // 1) decode 成功结算
    const dom1 = createFakeDocument();
    const s1 = createImageVisualSource('https://example.test/a.png', { document: dom1.doc });
    expect(s1.kind).toBe('still');
    expect(s1.url).toBe('https://example.test/a.png');
    s1.prepare();
    expect(dom1.created).toHaveLength(1);
    const img1 = dom1.created[0]!;
    expect(img1.tagName).toBe('img');
    expect(img1.src).toBe('https://example.test/a.png');
    let decodeResolve: (() => void) | undefined;
    img1.decodeImpl = () => new Promise<void>(resolve => { decodeResolve = resolve; });
    let resolved1 = 0;
    const p1 = s1.whenPresented();
    void p1.then(() => { resolved1 += 1; });
    await flushMicrotasks();
    expect(resolved1).toBe(0);
    decodeResolve?.();
    await flushMicrotasks();
    expect(resolved1).toBe(1);
    img1.dispatch('load');
    img1.dispatch('load');
    await flushMicrotasks();
    expect(resolved1).toBe(1);
    // 再次调用返回同一个 Promise
    expect(s1.whenPresented()).toBe(p1);
    s1.dispose();

    // 2) 没有 decode 时退回 onload
    const dom2 = createFakeDocument();
    const s2 = createImageVisualSource('https://example.test/b.png', { document: dom2.doc });
    s2.prepare();
    const img2 = dom2.created[0]!;
    delete img2.decode;
    let resolved2 = 0;
    const p2 = s2.whenPresented();
    void p2.then(() => { resolved2 += 1; });
    await flushMicrotasks();
    expect(resolved2).toBe(0);
    img2.dispatch('load');
    await flushMicrotasks();
    expect(resolved2).toBe(1);
    img2.dispatch('load');
    await flushMicrotasks();
    expect(resolved2).toBe(1);
    s2.dispose();

    // 3) 已经缓存完成的图片立即 resolve
    const dom3 = createFakeDocument();
    const s3 = createImageVisualSource('https://example.test/c.png', { document: dom3.doc });
    s3.prepare();
    const img3 = dom3.created[0]!;
    img3.complete = true;
    img3.naturalWidth = 120;
    await expect(s3.whenPresented()).resolves.toBeUndefined();
    s3.dispose();
  });

  it('静态图层源：加载失败时 reject，dispose 后不再等待', async () => {
    const dom = createFakeDocument();
    const source = createImageVisualSource('https://example.test/broken.png', { document: dom.doc });
    source.prepare();
    const img = dom.created[0]!;
    delete img.decode;
    const pending = source.whenPresented();
    const expectation = expect(pending).rejects.toThrow('场景图层加载失败');
    img.dispatch('error');
    await expectation;
    source.dispose();
    expect(img.src).toBe('');
  });

  it('视频图层源：优先 requestVideoFrameCallback 首帧，降级 loadeddata，且只结算一次', async () => {
    // 1) 支持 rVFC：loadeddata 不提前结算，首帧回调才结算
    const dom1 = createFakeDocument();
    const v1 = createVideoVisualSource('https://example.test/v1.mp4', { document: dom1.doc });
    expect(v1.kind).toBe('video');
    v1.prepare();
    const el1 = dom1.created[0]!;
    expect(el1.tagName).toBe('video');
    expect(el1.muted).toBe(true);
    expect(el1.playsInline).toBe(true);
    expect(el1.src).toBe('https://example.test/v1.mp4');
    expect(el1.loadCount).toBe(1);
    let played1 = 0;
    el1.playImpl = () => { played1 += 1; return Promise.resolve(); };
    let done1 = 0;
    const p1 = v1.whenPresented();
    void p1.then(() => { done1 += 1; });
    await flushMicrotasks();
    expect(played1).toBe(1);
    expect(done1).toBe(0);
    el1.dispatch('loadeddata');
    await flushMicrotasks();
    expect(done1).toBe(0);
    expect(typeof el1.frameCallback).toBe('function');
    el1.frameCallback?.();
    await flushMicrotasks();
    expect(done1).toBe(1);
    el1.dispatch('loadeddata');
    el1.frameCallback?.();
    await flushMicrotasks();
    expect(done1).toBe(1);
    expect(v1.whenPresented()).toBe(p1);
    v1.dispose();

    // 2) 不支持 rVFC：降级用 loadeddata
    const dom2 = createFakeDocument();
    const v2 = createVideoVisualSource('https://example.test/v2.mp4', { document: dom2.doc });
    v2.prepare();
    const el2 = dom2.created[0]!;
    delete el2.requestVideoFrameCallback;
    delete el2.cancelVideoFrameCallback;
    let done2 = 0;
    const p2 = v2.whenPresented();
    void p2.then(() => { done2 += 1; });
    await flushMicrotasks();
    expect(done2).toBe(0);
    el2.dispatch('loadeddata');
    await flushMicrotasks();
    expect(done2).toBe(1);
    el2.dispatch('loadeddata');
    await flushMicrotasks();
    expect(done2).toBe(1);
    v2.dispose();

    // 3) 自动播放被拒：退回 loadeddata 判定
    const dom3 = createFakeDocument();
    const v3 = createVideoVisualSource('https://example.test/v3.mp4', { document: dom3.doc });
    v3.prepare();
    const el3 = dom3.created[0]!;
    el3.playImpl = () => Promise.reject(new Error('autoplay blocked'));
    let done3 = 0;
    const p3 = v3.whenPresented();
    void p3.then(() => { done3 += 1; });
    await flushMicrotasks();
    el3.dispatch('loadeddata');
    await flushMicrotasks();
    expect(done3).toBe(1);
    v3.dispose();

    // 4) 视频错误事件 reject
    const dom4 = createFakeDocument();
    const v4 = createVideoVisualSource('https://example.test/v4.mp4', { document: dom4.doc });
    v4.prepare();
    const el4 = dom4.created[0]!;
    const p4 = v4.whenPresented();
    const expectation = expect(p4).rejects.toThrow('场景视频加载失败');
    el4.dispatch('error');
    await expectation;
    v4.dispose();
  });

  it('无 document 或 jsdom 环境：工厂优雅降级并立即 resolve', async () => {
    const image = createSceneVisualSource('https://example.test/x.png');
    expect(image.kind).toBe('still');
    expect(() => image.prepare()).not.toThrow();
    await expect(image.whenPresented()).resolves.toBeUndefined();
    image.dispose();

    const video = createSceneVisualSource('https://example.test/x.mp4', { kind: 'video', durationMs: 1200 });
    expect(video.kind).toBe('video');
    expect(video.durationMs).toBe(1200);
    video.prepare();
    await expect(video.whenPresented()).resolves.toBeUndefined();
    video.dispose();

    const layered = createSceneVisualSource('https://example.test/y.png', { kind: 'layers', durationMs: 3000 });
    expect(layered.kind).toBe('layers');
    expect(layered.durationMs).toBe(3000);

    const jsdomDom = createFakeDocument({ jsdom: true });
    const jsdomImage = createImageVisualSource('https://example.test/z.png', { document: jsdomDom.doc });
    jsdomImage.prepare();
    await expect(jsdomImage.whenPresented()).resolves.toBeUndefined();
    const jsdomVideo = createVideoVisualSource('https://example.test/z.mp4', { document: jsdomDom.doc });
    jsdomVideo.prepare();
    await expect(jsdomVideo.whenPresented()).resolves.toBeUndefined();
    expect(jsdomDom.created).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 规格 3：待机随机小动作调度器
// ---------------------------------------------------------------------------

describe('createAmbientActionScheduler · 待机小动作调度', () => {
  it('g) 概率命中进入 action、动作态不重抽、结束回 idle 并严格冷却 1 轮', () => {
    const clock = createClock();
    const actions: string[] = [];
    const states: AmbientSchedulerState[] = [];
    const rolls = [0.1, 0.9, 0.1, 0.0, 0.1, 0.0];
    let cursor = 0;
    const scheduler = createAmbientActionScheduler({
      loopDurationMs: 1000,
      probability: 0.5,
      actions: ['wave', 'blink', 'sway'],
      cooldownLoops: 1,
      rng: () => {
        const value = rolls[cursor] ?? 0.99;
        cursor += 1;
        return value;
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onAction: key => actions.push(key),
      onStateChange: state => states.push(state),
    });

    expect(scheduler.getState()).toBe('idle');
    scheduler.start();
    expect(clock.pending()).toBe(1);

    clock.advance(1000); // 第一次命中：roll 0.1 < 0.5，pick 0.9 → index 2
    expect(actions).toEqual(['sway']);
    expect(scheduler.getState()).toBe('action');
    expect(states).toEqual(['action']);
    expect(cursor).toBe(2);

    clock.advance(1000); // 动作态不重抽，也不消耗随机数
    expect(actions).toEqual(['sway']);
    expect(scheduler.getState()).toBe('action');
    expect(cursor).toBe(2);

    scheduler.notifyActionEnded();
    expect(scheduler.getState()).toBe('idle');
    expect(states).toEqual(['action', 'idle']);

    clock.advance(1000); // 冷却 1 轮：跳过
    expect(actions).toEqual(['sway']);
    expect(scheduler.getState()).toBe('idle');
    expect(cursor).toBe(2);

    clock.advance(1000); // 冷却结束后的下一轮再次命中：0.1 与 0.0 → 'wave'
    expect(actions).toEqual(['sway', 'wave']);
    expect(scheduler.getState()).toBe('action');
    expect(cursor).toBe(4);

    scheduler.stop();
    expect(scheduler.getState()).toBe('idle');
    expect(clock.pending()).toBe(0);
  });

  it('冷却轮数 cooldownLoops=2 时跳两轮，第三轮才允许再次命中', () => {
    const clock = createClock();
    const actions: string[] = [];
    const scheduler = createAmbientActionScheduler({
      loopDurationMs: 500,
      probability: 1,
      actions: ['nod'],
      cooldownLoops: 2,
      rng: () => 0,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onAction: key => actions.push(key),
    });

    scheduler.start();
    clock.advance(500);
    expect(actions).toEqual(['nod']);
    scheduler.notifyActionEnded();

    clock.advance(500);
    expect(actions).toEqual(['nod']);
    clock.advance(500);
    expect(actions).toEqual(['nod']);
    expect(scheduler.getState()).toBe('idle');

    clock.advance(500);
    expect(actions).toEqual(['nod', 'nod']);
    expect(scheduler.getState()).toBe('action');
    scheduler.stop();
    expect(clock.pending()).toBe(0);
  });

  it('isHidden 或 reducedMotion 为 true 时不触发动作，恢复后按正常节拍命中', () => {
    const clock = createClock();
    const actions: string[] = [];
    let hidden = true;
    let reduced = false;
    const scheduler = createAmbientActionScheduler({
      loopDurationMs: 1000,
      probability: 1,
      actions: ['wave'],
      rng: () => 0,
      isHidden: () => hidden,
      reducedMotion: () => reduced,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onAction: key => actions.push(key),
    });

    scheduler.start();
    clock.advance(3000);
    expect(actions).toEqual([]);
    expect(scheduler.getState()).toBe('idle');

    hidden = false;
    reduced = true;
    clock.advance(3000);
    expect(actions).toEqual([]);
    expect(scheduler.getState()).toBe('idle');

    reduced = false;
    clock.advance(1000);
    expect(actions).toEqual(['wave']);
    expect(scheduler.getState()).toBe('action');

    scheduler.notifyActionEnded();
    scheduler.stop();
    expect(clock.pending()).toBe(0);
  });

  it('空动作表、零概率与概率边界（rng 返回 1）均不触发', () => {
    const clock = createClock();
    const fired: string[] = [];

    const empty = createAmbientActionScheduler({
      loopDurationMs: 100,
      probability: 1,
      actions: [],
      rng: () => 0,
      onAction: key => fired.push(key),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    empty.start();
    clock.advance(1000);
    expect(fired).toEqual([]);
    expect(empty.getState()).toBe('idle');
    empty.stop();

    const zero = createAmbientActionScheduler({
      loopDurationMs: 100,
      probability: 0,
      actions: ['wave'],
      rng: () => 0,
      onAction: key => fired.push(key),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    zero.start();
    clock.advance(1000);
    expect(fired).toEqual([]);
    zero.stop();

    const boundary = createAmbientActionScheduler({
      loopDurationMs: 100,
      probability: 1,
      actions: ['wave'],
      rng: () => 1,
      onAction: key => fired.push(key),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    boundary.start();
    clock.advance(1000);
    expect(fired).toEqual([]);
    boundary.stop();
    expect(clock.pending()).toBe(0);
  });

  it('start/stop 幂等：不叠加计时器，stop 清空计时器，冷却为 0 时可立即再命中', () => {
    const clock = createClock();
    const fired: string[] = [];
    const scheduler = createAmbientActionScheduler({
      loopDurationMs: 1000,
      probability: 1,
      actions: ['wave'],
      cooldownLoops: 0,
      rng: () => 0,
      onAction: key => fired.push(key),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    // 未 start 不排程，idle 下 notifyActionEnded 无副作用
    scheduler.notifyActionEnded();
    expect(scheduler.getState()).toBe('idle');
    clock.advance(5000);
    expect(fired).toEqual([]);
    expect(clock.pending()).toBe(0);

    scheduler.start();
    scheduler.start();
    expect(clock.pending()).toBe(1);
    clock.advance(1000);
    expect(fired).toEqual(['wave']);
    expect(scheduler.getState()).toBe('action');

    clock.advance(1000); // 动作态不重抽
    expect(fired).toEqual(['wave']);

    scheduler.stop();
    expect(scheduler.getState()).toBe('idle');
    expect(clock.pending()).toBe(0);
    clock.advance(10000);
    expect(fired).toEqual(['wave']);

    scheduler.start();
    expect(clock.pending()).toBe(1);
    clock.advance(1000);
    expect(fired).toEqual(['wave', 'wave']);
    scheduler.notifyActionEnded();
    expect(scheduler.getState()).toBe('idle');
    clock.advance(1000); // cooldownLoops=0：下一轮立刻可再命中
    expect(fired).toEqual(['wave', 'wave', 'wave']);
    scheduler.stop();
    expect(clock.pending()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 规格 4：图层配置与源码红线
// ---------------------------------------------------------------------------

describe('PresenceLayerSpec · 图层配置与源码红线', () => {
  it('规范化舞台图层规格：URL 去空白、不透明度与光效强度夹到 0~1', () => {
    const spec: PresenceLayerSpec = {
      illustrationUrl: 'https://example.test/hero.png',
      variantUrl: 'https://example.test/hero-alt.png',
      backgroundUrl: 'https://example.test/bg.png',
      opacity: 1.6,
      glowIntensity: -0.3,
      reducedMotionNote: '静态舞台，不播放微动作',
    };
    const normalized = normalizePresenceLayerSpec(spec);
    expect(normalized).toEqual({
      illustrationUrl: 'https://example.test/hero.png',
      variantUrl: 'https://example.test/hero-alt.png',
      backgroundUrl: 'https://example.test/bg.png',
      opacity: 1,
      glowIntensity: 0,
      reducedMotionNote: '静态舞台，不播放微动作',
    });

    const minimal = normalizePresenceLayerSpec({
      illustrationUrl: '  https://example.test/only.png  ',
      opacity: 0.4,
      glowIntensity: 0.5,
      reducedMotionNote: '关闭动效',
    });
    expect(minimal).toEqual({
      illustrationUrl: 'https://example.test/only.png',
      opacity: 0.4,
      glowIntensity: 0.5,
      reducedMotionNote: '关闭动效',
    });
    expect('variantUrl' in minimal).toBe(false);
    expect('backgroundUrl' in minimal).toBe(false);

    const blob = normalizePresenceLayerSpec({
      illustrationUrl: 'blob:https://example.test/abc',
      backgroundUrl: '/assets/stage/bg.webp',
      opacity: Number.NaN,
      glowIntensity: Number.POSITIVE_INFINITY,
      reducedMotionNote: '',
    });
    expect(blob.illustrationUrl).toBe('blob:https://example.test/abc');
    expect(blob.backgroundUrl).toBe('/assets/stage/bg.webp');
    expect(blob.opacity).toBe(1);
    expect(blob.glowIntensity).toBe(0);
  });

  it('内联数据地址被拒绝，仅接受 URL 字符串', () => {
    // 动态拼接，避免测试源码自身出现被禁止的字面量
    const inlineUrl = ['da', 'ta:image/png;', 'ba', 'se64', 'AAAA'].join('');
    expect(() => normalizePresenceLayerSpec({
      illustrationUrl: inlineUrl,
      opacity: 1,
      glowIntensity: 0,
      reducedMotionNote: '',
    })).toThrow('URL');
    expect(() => normalizePresenceLayerSpec({
      illustrationUrl: 'https://example.test/ok.png',
      variantUrl: inlineUrl,
      opacity: 1,
      glowIntensity: 0,
      reducedMotionNote: '',
    })).toThrow('URL');
    expect(() => normalizePresenceLayerSpec({
      illustrationUrl: 'https://example.test/ok.png',
      backgroundUrl: inlineUrl,
      opacity: 1,
      glowIntensity: 0,
      reducedMotionNote: '',
    })).toThrow('URL');
    expect(() => normalizePresenceLayerSpec({
      illustrationUrl: '   ',
      opacity: 1,
      glowIntensity: 0,
      reducedMotionNote: '',
    })).toThrow('不能为空');
  });

  it('h) 源码与测试文件不含内联图片前缀或编码数据字面量', () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const files = [
      'src/client/stage-n1/presence/types.ts',
      'src/client/stage-n1/presence/sceneTransition.ts',
      'src/client/stage-n1/presence/ambientPolicy.ts',
      'src/client/stage-n1/presence/index.ts',
      'tests/presence-stage.test.ts',
    ];
    const inlineImagePattern = ['da', 'ta:image'].join('');
    const inlineEncodingPattern = ['ba', 'se64'].join('');
    for (const relative of files) {
      const text = readFileSync(join(root, relative), 'utf8');
      expect(text.includes(inlineImagePattern), relative).toBe(false);
      expect(text.toLowerCase().includes(inlineEncodingPattern), relative).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 判据自证：断言确实会抓住乱序，测试不是恒真
// ---------------------------------------------------------------------------

async function collectNormalSequence(): Promise<string[]> {
  const clock = createClock();
  const events: string[] = [];
  const transition = createFakeSource('https://example.test/curtain.png');
  const target = createFakeSource('https://example.test/target.png');
  const controller = createSceneTransitionController({
    initialScene: 'a',
    routes: {
      b: { createSource: () => transition.source, createTargetSource: () => target.source },
    },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onEvent: event => events.push(event.type),
  });
  controller.go('b');
  clock.advance(50);
  transition.resolve();
  await flushMicrotasks();
  clock.advance(1950); // t = 2000，进入交接
  expect(events).toEqual(['leaving', 'start', 'swap', 'enter']);
  target.resolve();
  await flushMicrotasks();
  return events;
}

describe('变异自证 · 断言可失败', () => {
  it('i) 故意构造错误期望顺序会被断言捕获抛错，正确顺序通过', async () => {
    const actual = await collectNormalSequence();
    expect(actual).toEqual(['leaving', 'start', 'swap', 'enter', 'fade', 'done']);

    // 变异：把 swap 与 enter 对调，构造一个乱序期望
    const mutated = actual.map(item => (item === 'swap' ? 'enter' : item === 'enter' ? 'swap' : item));
    expect(mutated).not.toEqual(actual);
    expect(() => {
      expect(actual).toEqual(mutated);
    }).toThrow();

    // 正确顺序断言仍然通过，并额外锁定 fade 必须晚于 enter、早于 done
    expect(actual).toEqual(['leaving', 'start', 'swap', 'enter', 'fade', 'done']);
    expect(actual.indexOf('fade')).toBeGreaterThan(actual.indexOf('enter'));
    expect(actual.indexOf('fade')).toBeLessThan(actual.indexOf('done'));
  });
});
