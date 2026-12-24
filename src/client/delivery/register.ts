/**
 * 样板 1 右栏「成果」Tab 与浮窗审片注册辅助（供 PM 在集成窗口一行接入，不碰 `App.tsx`/`index.tsx`）。
 *
 * 接入方式：
 *   import { registerSample1DeliverablePanel } from './delivery/register.ts';
 *   ctx.effect(() => registerSample1DeliverablePanel(ctx), 'dsh-superfish: sample-1 deliverable panel');
 *
 * 注册内容（全部鸭子类型、try/catch 包裹、幂等 disposer）：
 * 1. `sidebarRightTabs.register` 两个 tab 类型：
 *    - `superfish-delivery-reader`：浮窗/侧栏宽审片正文（与 `openContent(..., { destination: 'float' })` 对应）；
 *    - `superfish-project-results`：右栏「项目成果」Tab（380px 紧凑货架，默认 projectKey 言纹第 3 集）。
 * 2. `ctx.slots.inject('sidebar.right.pane.tab', ...)` 注册对应 key 的正文组件；
 *    回调体内严格 `try { ... } catch { return () => {}; }`，处理 `inject` 返回 `undefined` 的情况。
 * 注：本文件为 `.ts` 后缀，统一使用 `createElement` 构造 React 节点。
 */
import { createElement, useState, type ReactElement } from "react";
import { DeliveryReader, DELIVERY_READER_CONTENT_KIND, type DeliveryReaderProps } from "./DeliveryReader.tsx";
import { ProjectResultsPage, type ProjectResultsPageProps } from "../pages/projects-v3/ProjectResultsPage.tsx";
import type { DeliveryDensity, HostContextLike } from "./types.ts";

export { DELIVERY_READER_CONTENT_KIND } from "./DeliveryReader.tsx";

export const PROJECT_RESULTS_TAB_KIND = "superfish-project-results";
export const DELIVERY_READER_TAB_ID = "dsh-superfish/delivery-reader";
export const PROJECT_RESULTS_TAB_ID = "dsh-superfish/project-results";

export interface RegisterSample1Options {
  readonly projectKey?: string;
  readonly apiBase?: string;
}

interface TabBodyProps {
  readonly useTabInfo?: () => unknown;
  readonly params?: Record<string, unknown>;
  readonly content?: Record<string, unknown>;
}

function readNavigationParams(props: TabBodyProps): Record<string, unknown> {
  // 宿主真实形状：useTabInfo().tab.navigation.params
  if (typeof props.useTabInfo === "function") {
    try {
      const info = props.useTabInfo() as {
        tab?: { navigation?: { params?: unknown } };
      } | undefined;
      const navParams = info?.tab?.navigation?.params;
      if (navParams && typeof navParams === "object") {
        return navParams as Record<string, unknown>;
      }
    } catch {
      // 非宿主环境或 hook 尚未就绪时走 props 兜底
    }
  }
  if (props.params && typeof props.params === "object") return props.params;
  if (props.content && typeof props.content === "object") return props.content;
  return {};
}

/** 浮窗/侧栏宽审片 tab 正文：以 `openContent` 传入的 detail / annotations / 进度为首帧种子继续审片 */
function DeliveryReaderTabBody(props: TabBodyProps): ReactElement {
  const raw = readNavigationParams(props);
  const nested =
    raw["payload"] && typeof raw["payload"] === "object"
      ? (raw["payload"] as Record<string, unknown>)
      : raw;
  const detail = nested["detail"] as DeliveryReaderProps["detail"];
  const krId = typeof nested["krId"] === "string" ? nested["krId"] : undefined;
  const versionId = typeof nested["versionId"] === "string" ? nested["versionId"] : undefined;
  const currentTimeSec = typeof nested["currentTimeSec"] === "number" ? nested["currentTimeSec"] : undefined;
  const projectKey = typeof nested["projectKey"] === "string" ? nested["projectKey"] : undefined;
  const initialAnnotations = Array.isArray(nested["annotations"])
    ? (nested["annotations"] as DeliveryReaderProps["annotations"])
    : detail?.annotations;

  const [sharedAnnotations, setSharedAnnotations] = useState(initialAnnotations);
  const readerProps: DeliveryReaderProps = {
    ...(krId ? { krId } : {}),
    ...(detail ? { detail: { ...detail, annotations: [...(sharedAnnotations ?? detail.annotations)] } } : {}),
    ...(versionId ? { initialVersionId: versionId } : {}),
    ...(projectKey ? { projectKey } : {}),
    ...(currentTimeSec !== undefined ? { initialTimeSec: currentTimeSec } : {}),
    ...(sharedAnnotations ? { annotations: sharedAnnotations, onAnnotationsChange: (next) => { setSharedAnnotations(next); } } : {}),
    density: "full",
    themeMode: nested["themeMode"] === "dark" || nested["themeMode"] === "light" ? nested["themeMode"] : "auto",
  };
  return createElement(DeliveryReader, readerProps);
}

function makeProjectResultsTabBody(options?: RegisterSample1Options) {
  return function ProjectResultsTabBody(props: TabBodyProps): ReactElement {
    const raw = readNavigationParams(props);
    const pk =
      typeof raw["projectKey"] === "string"
        ? raw["projectKey"]
        : options?.projectKey;
    const density: DeliveryDensity = "compact";
    const pageProps: ProjectResultsPageProps = {
      density,
      initialDensity: density,
      ...(pk ? { projectKey: pk } : {}),
      ...(options?.apiBase ? { apiBase: options.apiBase } : {}),
    };
    return createElement(ProjectResultsPage, pageProps);
  };
}

function asDisposer(value: unknown): () => void {
  return typeof value === "function" ? (value as () => void) : () => {};
}

export function registerSample1DeliverablePanel(
  ctxInput: unknown,
  options?: RegisterSample1Options,
): () => void {
  const ctx = ctxInput as HostContextLike | null | undefined;
  if (!ctx || typeof ctx !== "object") return () => {};

  const disposers: Array<() => void> = [];
  const add = (d: () => void): void => {
    disposers.push(d);
  };

  const readService = (name: string): Record<string, unknown> | undefined => {
    try {
      if (name === "sidebarRightTabs" && ctx.sidebarRightTabs) return ctx.sidebarRightTabs as unknown as Record<string, unknown>;
      const svc = typeof ctx.get === "function" ? ctx.get(name) : undefined;
      return svc !== null && typeof svc === "object" ? (svc as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  };

  // 1. 注册右侧栏 tab 类型（sidebarRightTabs.register）
  try {
    const tabsRegistry = readService("sidebarRightTabs");
    const registerFn = tabsRegistry?.["register"];
    if (typeof registerFn === "function") {
      const callRegister = (def: Record<string, unknown>): void => {
        try {
          const res = (registerFn as (d: Record<string, unknown>) => unknown).call(tabsRegistry, def);
          add(asDisposer(res));
        } catch {
          // 已存在同名类型或宿主拒绝时静默跳过，保证其余注册继续
        }
      };
      callRegister({
        id: DELIVERY_READER_TAB_ID,
        kind: DELIVERY_READER_CONTENT_KIND,
        multiple: true,
        keepMounted: true,
        title: () => "审片预览",
      });
      callRegister({
        id: PROJECT_RESULTS_TAB_ID,
        kind: PROJECT_RESULTS_TAB_KIND,
        multiple: false,
        keepMounted: true,
        title: () => "成果",
      });
    }
  } catch {
    // 无 sidebarRightTabs 服务时不阻塞其它注册
  }

  // 2. 注册 tab 正文组件到 keyed 槽位 `sidebar.right.pane.tab`
  try {
    const slots = ctx.slots;
    if (slots && typeof slots.inject === "function" && typeof slots.register === "function") {
      const injectFn = slots.inject.bind(slots);
      const registerSlot = slots.register.bind(slots);

      const bodyForDelivery: (props: TabBodyProps) => ReactElement = DeliveryReaderTabBody;
      const bodyForResults = makeProjectResultsTabBody(options);

      const tryInject = (key: string, component: unknown): void => {
        try {
          const ret = injectFn("sidebar.right.pane.tab", () => {
            try {
              const d = registerSlot(
                { name: "sidebar.right.pane.tab", key },
                component,
              );
              return asDisposer(d);
            } catch {
              return () => {};
            }
          });
          // 宿主某些形态下 inject 返回 undefined，统一经 asDisposer 收敛为幂等空函数
          add(asDisposer(ret));
        } catch {
          // 槽位未声明或宿主未挂载时忽略
        }
      };

      tryInject(DELIVERY_READER_TAB_ID, bodyForDelivery);
      tryInject(PROJECT_RESULTS_TAB_ID, bodyForResults);
    }
  } catch {
    // 任何槽位异常均不外抛
  }

  let disposed = false;
  return (): void => {
    if (disposed) return;
    disposed = true;
    for (const d of [...disposers].reverse()) {
      try {
        d();
      } catch {
        // 幂等 disposer：单个清理失败不影响其它清理
      }
    }
    disposers.length = 0;
  };
}

/** 别名导出，便于 PM 按槽位命名习惯调用。 */
export function registerSample1Slots(
  ctxInput: unknown,
  options?: RegisterSample1Options,
): () => void {
  return registerSample1DeliverablePanel(ctxInput, options);
}
