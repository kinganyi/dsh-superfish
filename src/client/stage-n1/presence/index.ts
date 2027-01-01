/**
 * 角色存在舞台（Presence Stage）调度骨架的统一出口。
 * 纯 TypeScript 实现：4 拍镜头过渡状态机、待机小动作调度器、
 * 浏览器图层源工厂与舞台图层规格，不依赖 React、路由或后端模块。
 */
export * from './types.ts';
export * from './sceneTransition.ts';
export * from './ambientPolicy.ts';
