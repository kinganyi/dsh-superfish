/**
 * R-02 / R-27 随身球可见性偏好（本地持久化，不写后端 prefs schema）。
 *
 * - 默认隐藏（R-27）：localStorage 未显式存过该键时，isOrbVisible() 返回 false，
 *   真实桌面 shell.overlay 入口（OrbOverlay）因此不挂载随身球。
 * - 用户主动开启后存 "1" 显示、关闭后存 "0" 隐藏；后续启动尊重已存储的选择。
 * - 直接挂载 <CompanionOrb> 的独立测试/预览用 useOrbVisible(true)：未设置时仍默认可见，
 *   但显式 "0" 隐藏、"1" 显示，保留 R-02 的隐藏与设置开关机制。
 * - localStorage 不可用（异常/隐私模式）时安全回退到调用方给定的 defaultVisible，不阻塞界面。
 * - 变更后派发自定义事件；同一文档内订阅自定义事件，其它文档的变更由 storage 事件同步。
 */
import { useCallback, useSyncExternalStore } from "react";

export const ORB_VISIBLE_STORAGE_KEY = "dsh-superfish:companion-orb-visible:v1";
export const ORB_VISIBILITY_EVENT = "dsh-superfish:orb-visibility-changed";

/** 只有用户显式存过 "1" 才显示；无存储键、存 "0" 或存储不可用一律默认隐藏。 */
export function isOrbVisible(): boolean {
  try {
    return localStorage.getItem(ORB_VISIBLE_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function readOrbVisible(defaultVisible: boolean): boolean {
  try {
    const stored = localStorage.getItem(ORB_VISIBLE_STORAGE_KEY);
    if (stored === "1") return true;
    if (stored === "0") return false;
    return defaultVisible;
  } catch {
    // 嵌入 WebView 或隐私模式可能禁用 localStorage：回退到调用方的默认值。
    return defaultVisible;
  }
}

export function setOrbVisible(visible: boolean): void {
  try {
    localStorage.setItem(ORB_VISIBLE_STORAGE_KEY, visible ? "1" : "0");
  } catch {
    // 存储不可用时只影响持久化；本次仍派发事件让当前页立即生效。
  }
  try {
    window.dispatchEvent(new Event(ORB_VISIBILITY_EVENT));
  } catch {
    // 非浏览器环境（纯函数测试/SSR）无需派发。
  }
}

function subscribe(refresh: () => void): () => void {
  window.addEventListener(ORB_VISIBILITY_EVENT, refresh);
  window.addEventListener("storage", refresh);
  return () => {
    window.removeEventListener(ORB_VISIBILITY_EVENT, refresh);
    window.removeEventListener("storage", refresh);
  };
}

/**
 * 订阅随身球显示偏好。
 * - OrbOverlay 与设置页使用默认 false：未设置即隐藏；
 * - 直接挂载 <CompanionOrb> 使用 useOrbVisible(true)：未设置时保持可见，显式关闭仍隐藏；
 * - SSR/非浏览器快照回退为 defaultVisible。
 */
export function useOrbVisible(defaultVisible = false): boolean {
  const getSnapshot = useCallback(() => readOrbVisible(defaultVisible), [defaultVisible]);
  return useSyncExternalStore(subscribe, getSnapshot, () => defaultVisible);
}
