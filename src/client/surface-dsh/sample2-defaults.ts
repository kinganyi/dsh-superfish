/**
 * Sample 2 synthetic preview data — no production identifiers.
 * Used only when a preview shell renders without the live SAMPLE-2 API.
 */
import type {
  BotRuntimeRow,
  ContextCardData,
  ForwardDialogPeer,
  RuntimeOption,
  SteeringMemberRow,
  SteeringPanelData,
} from "./sample2-types.ts";

export const SAMPLE2_DEFAULT_RUNTIME_OPTIONS: readonly RuntimeOption[] = [
  {
    deviceId: "local_desktop",
    deviceLabel: "本机 DESKTOP",
    agents: [
      {
        agentId: "dsh_native",
        agentLabel: "DSH 原生",
        models: ["deepseek-flash", "deepseek-pro"],
        defaultModel: "deepseek-flash",
      },
      {
        agentId: "claude_code",
        agentLabel: "Claude Code",
        models: ["claude-sonnet-4"],
        defaultModel: "claude-sonnet-4",
      },
    ],
  },
  {
    deviceId: "win_studio_02",
    deviceLabel: "远端工作站 WIN-STUDIO-02",
    agents: [
      {
        agentId: "codex_cli",
        agentLabel: "Codex CLI",
        models: ["gpt-5.2-codex"],
        defaultModel: "gpt-5.2-codex",
      },
    ],
  },
  {
    deviceId: "win_mix_01",
    deviceLabel: "远端工作站 WIN-MIX-01",
    agents: [
      {
        agentId: "dsh_native",
        agentLabel: "DSH 原生",
        models: ["deepseek-flash"],
        defaultModel: "deepseek-flash",
      },
    ],
  },
];

const PAPER: BotRuntimeRow = {
  botId: "bot_paper",
  name: "编剧阿纸",
  helmetColor: "#3b82f6",
  sessionUid: "sess_writer",
  deviceLabel: "本机 DESKTOP",
  agentLabel: "DSH 原生",
  modelLabel: "deepseek-flash",
  status: "running",
  currentTaskText: "打磨第 3 集开场台词",
  runtimeSource: "inherited",
  runtimeSourceLabel: "继承自会话设置",
  locationHint: "本机会话",
};

export const SAMPLE2_DEFAULT_PEERS: readonly BotRuntimeRow[] = [
  {
    botId: "bot_storyboard",
    name: "分镜师老白",
    helmetColor: "#ef4444",
    sessionUid: "sess_storyboard",
    deviceLabel: "远端工作站 WIN-STUDIO-02",
    agentLabel: "Codex CLI",
    modelLabel: "gpt-5.2-codex",
    status: "idle",
    currentTaskText: "等待新任务",
    runtimeSource: "peer_default",
    runtimeSourceLabel: "伙伴默认偏好",
    locationHint: "远端工作站",
  },
  {
    botId: "bot_editor",
    name: "剪辑阿剪",
    helmetColor: "#f59e0b",
    sessionUid: "sess_editor",
    deviceLabel: "本机 DESKTOP",
    agentLabel: "Claude Code",
    modelLabel: "claude-sonnet-4",
    status: "running",
    currentTaskText: "重绘 24 秒牌匾镜头",
    runtimeSource: "inherited",
    runtimeSourceLabel: "继承自会话设置",
    locationHint: "本机会话",
  },
  {
    botId: "bot_sound",
    name: "混音师小满",
    helmetColor: "#10b981",
    sessionUid: "sess_sound",
    deviceLabel: "远端工作站 WIN-MIX-01",
    agentLabel: "DSH 原生",
    modelLabel: "deepseek-flash",
    status: "standby",
    currentTaskText: "等待混音复核",
    runtimeSource: "peer_default",
    runtimeSourceLabel: "伙伴默认偏好",
    locationHint: "远端工作站",
  },
  {
    botId: "bot_workbuddy",
    name: "外部协作伙伴",
    helmetColor: "#8b5cf6",
    sessionUid: "sess_workbuddy",
    deviceLabel: "WorkBuddy 外部桥",
    agentLabel: "只读桥接收",
    modelLabel: "外部模型",
    status: "external_bridge",
    currentTaskText: "只读桥接收",
    runtimeSource: "explicit",
    runtimeSourceLabel: "外部桥接收",
    locationHint: "外部",
  },
];

export const SAMPLE2_DEFAULT_CONTEXT_CARD: ContextCardData = {
  projectKey: "proj_yanwen_ep3",
  projectName: "言纹 · 第 3 集",
  streamId: "line_script",
  streamName: "剧本工作线",
  bot: PAPER,
  peers: SAMPLE2_DEFAULT_PEERS,
  availableTargets: SAMPLE2_DEFAULT_RUNTIME_OPTIONS,
};

export const SAMPLE2_DEFAULT_STREAMS: readonly { streamId: string; streamName: string }[] = [
  { streamId: "line_script", streamName: "剧本工作线" },
  { streamId: "line_visual", streamName: "画面与镜头" },
  { streamId: "line_audio", streamName: "声音与混音" },
];

export const SAMPLE2_DEFAULT_STEERING_MEMBERS: readonly SteeringMemberRow[] = [
  { botId: "bot_paper", name: "编剧阿纸", deviceLabel: "本机 DESKTOP", agentLabel: "DSH 原生", status: "running" },
  { botId: "bot_storyboard", name: "分镜师老白", deviceLabel: "远端工作站 WIN-STUDIO-02", agentLabel: "Codex CLI", status: "idle" },
  { botId: "bot_editor", name: "剪辑阿剪", deviceLabel: "本机 DESKTOP", agentLabel: "Claude Code", status: "running" },
  { botId: "bot_sound", name: "混音师小满", deviceLabel: "远端工作站 WIN-MIX-01", agentLabel: "DSH 原生", status: "standby" },
  { botId: "bot_workbuddy", name: "外部协作伙伴", deviceLabel: "WorkBuddy 外部桥", agentLabel: "只读桥接收", status: "external_bridge" },
  { botId: "bot_poster", name: "海报设计师阿蓝", deviceLabel: "本机 DESKTOP", agentLabel: "DSH 原生", status: "idle" },
];

export const SAMPLE2_DEFAULT_STEERING_DATA: SteeringPanelData = {
  unreadCount: 2,
  todoCount: 5,
  memberCount: 6,
  hopBlocked: false,
  messages: [
    {
      id: "msg_1",
      author: "分镜师老白",
      text: "第 3 集分镜稿先出 6 个镜头，开场用眼睛特写。",
      createdAt: "2026-12-24 21:30",
      sourceSessionUid: "sess_storyboard",
      sourceLabel: "分镜师老白 · 会话",
      kind: "discussion",
    },
    {
      id: "msg_2",
      author: "剪辑阿剪",
      text: "24 秒的牌匾镜头需要重绘，等我出新的画面。",
      createdAt: "2026-12-24 21:42",
      sourceSessionUid: "sess_editor",
      sourceLabel: "剪辑阿剪 · 会话",
      kind: "discussion",
    },
  ],
  todos: [
    { id: "todo_1", text: "确认第 3 集分镜稿", assignee: "编剧阿纸", done: false },
    { id: "todo_2", text: "重绘 24 秒牌匾镜头", assignee: "剪辑阿剪", done: false },
    { id: "todo_3", text: "复核第 3 集混音", assignee: "混音师小满", done: false },
    { id: "todo_4", text: "确认第 3 集封面文案", assignee: "海报设计师阿蓝", done: false },
    { id: "todo_5", text: "整理第 2 集已验收成片", assignee: "编剧阿纸", done: false },
  ],
  members: SAMPLE2_DEFAULT_STEERING_MEMBERS,
};

export const SAMPLE2_DEFAULT_FORWARD_PEERS: readonly ForwardDialogPeer[] = [
  { botId: "bot_storyboard", name: "分镜师老白", sessionUid: "sess_storyboard", deviceLabel: "远端工作站 WIN-STUDIO-02 · Codex CLI" },
  { botId: "bot_poster", name: "海报设计师阿蓝", sessionUid: "sess_poster", deviceLabel: "本机 DESKTOP · DSH 原生" },
  { botId: "bot_editor", name: "剪辑阿剪", sessionUid: "sess_editor", deviceLabel: "本机 DESKTOP · Claude Code" },
];
