/**
 * SAMPLE-1 preview seed — synthetic project `proj_yanwen_ep3`「言纹 · 第 3 集交付」.
 *
 * All IDs are readable short strings (never production ULIDs). Re-running is deterministic:
 * the sample tables are cleared and re-filled. Optional `mediaDir` generates the synthetic
 * sample media there (never into src/ or lib/).
 */
import { createHash } from "node:crypto";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { inImmediateTx } from "../../storage/sqlite-engine.ts";
import { clearArtifactSampleTables, ensureArtifactSampleSchema } from "../../storage/artifact-store.ts";
import { ensureSampleMedia } from "./media-generator.ts";
import { SAMPLE1_PROJECT_KEY, type SheetView, type ZipTreeEntry } from "../../domain/artifacts/sample1-contract.ts";

type Cell = string | number | null;
type Row = Record<string, Cell>;

export const SAMPLE1_SEED_IDS = {
  projectKey: SAMPLE1_PROJECT_KEY,
  streams: { script: "ws_script", visual: "ws_visual", sound: "ws_sound" },
  krs: {
    video: "kr_video_v3",
    xlsx: "kr_xlsx_story",
    markdown: "kr_markdown_setting",
    image: "kr_image_character",
    zip: "kr_zip_package",
    accepted: "kr_episode1_accepted",
    draft: "kr_test_draft",
  },
  versions: {
    videoV1: "ver_video_v1",
    videoV2: "ver_video_v2",
    videoV3: "ver_video_v3",
    videoV4: "ver_video_v4",
    xlsxV1: "ver_xlsx_v1",
    markdownV1: "ver_md_v1",
    imageV1: "ver_image_v1",
    imageV2: "ver_image_v2",
    zipV1: "ver_zip_v1",
    acceptedV2: "ver_episode1_v2",
    draftV1: "ver_draft_v1",
  },
  annotations: {
    videoTime1250: "ann_video_v3_time_1250",
    videoRange2400: "ann_video_v3_range_2400",
    videoTextBgm: "ann_video_v3_text_bgm",
    imageCuff: "ann_image_v2_cuff",
  },
  assets: {
    settingMd: "asset_setting_md",
    scriptFinal: "asset_script_final",
    shotTable: "asset_shot_table",
    soundNotes: "asset_sound_notes",
    episode1Notes: "asset_episode1_notes",
  },
} as const;

export const SAMPLE1_MARKDOWN_TEXT = [
  "# 场景设定与色彩脚本",
  "",
  "## 一、整体基调",
  "",
  "- 主色：黛青 #1d3540、烛金 #d8a657",
  "- 关键词：雨夜、烛火、古街",
  "",
  "| 场景 | 主色 | 光源 | 出现镜号 |",
  "| --- | --- | --- | --- |",
  "| 雨夜古街 | 黛青 | 灯笼暖光 | 1-3 |",
  "| 祠堂内景 | 墨褐 | 烛火 | 4-7 |",
  "| 晨光古街 | 浅金 | 晨光 | 8 |",
  "",
  "## 二、场景设定图",
  "",
  "![雨夜古街设定图](/superfish/api/v3/seed-media/scene_setting_01.png)",
  "",
  "![祠堂内景设定图](/superfish/api/v3/seed-media/scene_setting_02.png)",
  "",
  "## 三、待办清单",
  "",
  "- [x] 确认雨夜古街的主色板",
  "- [ ] 补第 3 场夜戏的光位示意",
  "- [ ] 给祠堂牌匾补手写字样",
  "- [ ] 核对晨光场景的色温",
  "",
  "## 四、镜头语言",
  "",
  "雨夜古街以手持跟拍为主，进入祠堂后改用固定机位，晨光段落缓慢拉远收尾。",
].join("\n");

export const SAMPLE1_IMAGE_URLS = [
  "/superfish/api/v3/seed-media/scene_setting_01.png",
  "/superfish/api/v3/seed-media/scene_setting_02.png",
] as const;

export const SAMPLE1_SHEETS: SheetView[] = [
  {
    name: "分镜表",
    columns: ["镜号", "景别", "画面描述", "台词", "时长(s)", "备注"],
    rows: [
      ["1", "特写", "黑场渐亮，少年睁眼", "（无）", "2.0", "开场"],
      ["2", "全景", "雨夜古街，灯笼摇晃", "这城里，从不过节。", "4.5", ""],
      ["3", "中景", "少年撑伞回头", "谁在叫我？", "3.0", ""],
      ["4", "近景", "祠堂牌匾特写", "匾上四字：长夜将明", "2.5", "牌匾待重绘"],
      ["5", "全景", "祠堂内景，烛火摇曳", "（无）", "5.0", ""],
      ["6", "特写", "少女递出玉佩", "拿着，别回头。", "4.0", ""],
      ["7", "中景", "两人并肩走出祠堂", "下一站，城隍庙。", "5.0", ""],
      ["8", "全景", "晨光洒落古街", "（无）", "6.0", "结尾悬念"],
    ],
    freezeFirstRow: true,
  },
  {
    name: "台词表",
    columns: ["场次", "镜号", "角色", "台词", "情绪提示"],
    rows: [
      ["第1场", "2", "少年", "这城里，从不过节。", "低声"],
      ["第1场", "3", "少年", "谁在叫我？", "警觉"],
      ["第1场", "4", "旁白", "匾上四字：长夜将明。", "平静"],
      ["第2场", "6", "少女", "拿着，别回头。", "急切"],
      ["第2场", "7", "少年", "下一站，城隍庙。", "坚定"],
      ["第2场", "8", "旁白", "天亮了。", "收束"],
    ],
    freezeFirstRow: true,
  },
];

export const SAMPLE1_ZIP_TREE: ZipTreeEntry[] = [
  { path: "第 2 集资料包/", kind: "dir", sizeText: "—" },
  {
    path: "第 2 集资料包/成片说明.md",
    kind: "file",
    sizeText: "2.1 KB",
    previewText: "# 第 2 集成片说明\n\n- 时长：45 秒\n- 分辨率：1280×720\n- 版本：V1\n",
  },
  {
    path: "第 2 集资料包/台词本.txt",
    kind: "file",
    sizeText: "1.8 KB",
    previewText: "第 1 场\n少年：这城里，从不过节。\n少女：拿着，别回头。\n",
  },
  {
    path: "第 2 集资料包/第 2 集分镜稿.pdf",
    kind: "file",
    sizeText: "88 KB",
    previewUrl: "/superfish/api/v3/seed-media/episode2_package.pdf",
  },
];

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function insertRow(db: SqlDatabase, table: string, row: Row): void {
  const cols = Object.keys(row);
  const marks = cols.map(() => "?").join(",");
  db.prepare(`INSERT INTO ${table} (${cols.join(",")}) VALUES (${marks})`).run(
    ...cols.map((c) => row[c]),
  );
}

function mediaUrl(name: string): string {
  return `/superfish/api/v3/seed-media/${name}`;
}

export interface SeedSample1Options {
  readonly mediaDir?: string;
}

export interface SeedSample1Summary {
  readonly projectKey: string;
  readonly krs: number;
  readonly streams: number;
  readonly sessions: number;
  readonly annotations: number;
  readonly mediaMode: string;
}

export function seedSample1Preview(
  db: SqlDatabase,
  options?: SeedSample1Options | string,
): SeedSample1Summary {
  ensureArtifactSampleSchema(db);
  const mediaDir = typeof options === "string" ? options : options?.mediaDir;
  let mediaMode = "none";
  if (mediaDir) {
    try {
      mediaMode = ensureSampleMedia(mediaDir).mediaMode;
    } catch {
      mediaMode = "placeholder";
    }
  }

  const created = "2026-12-18T09:00:00.000Z";
  const updated = "2026-12-24T18:00:00.000Z";

  inImmediateTx(db, () => {
    clearArtifactSampleTables(db);

    insertRow(db, "sf_art_v3_projects", {
      project_key: SAMPLE1_PROJECT_KEY,
      title: "言纹 · 第 3 集交付",
      goal_text: "做出一部让观众追下去的东方奇幻短剧",
      progress_text: "4 / 11 项关键成果已验收（36%）",
      progress_hint: "项目不以 100% 为必须终点",
      created_at: created,
      updated_at: updated,
    });

    const streams: Array<[string, string, string, string, number]> = [
      ["ws_script", "剧本与台词", "编剧阿纸", "5/8", 10],
      ["ws_visual", "画面与镜头", "分镜师老白", "4/6", 20],
      ["ws_sound", "声音与混音", "混音师小满", "3/7", 30],
    ];
    for (const [id, name, lead, progress, sort] of streams) {
      insertRow(db, "sf_art_v3_streams", {
        stream_id: id,
        project_key: SAMPLE1_PROJECT_KEY,
        name,
        lead_name: lead,
        progress_text: progress,
        sort_order: sort,
        created_at: created,
      });
    }

    const sessions: Array<[string, string, string, string, string, string, string, number]> = [
      ["ses_script_01", "ws_script", "第 3 集台词本 · 终稿", "编剧", "本机 · DSH 原生 Agent", "12 分钟前", "在改第 4 场对白", 10],
      ["ses_script_02", "ws_script", "分场大纲 · 第 3 集", "剧本统筹", "本机 · DSH 原生 Agent", "1 小时前", "核对第 5 场伏笔", 20],
      ["ses_visual_01", "ws_visual", "分镜表 · 第 3 集", "分镜师", "远端工作站 WIN-STUDIO-02 · Codex CLI", "3 分钟前", "重绘 24 秒牌匾镜头", 10],
      ["ses_visual_02", "ws_visual", "场景设定与色彩脚本", "美术指导", "本机 · Claude Code", "25 分钟前", "补第 3 场色彩脚本", 20],
      ["ses_sound_01", "ws_sound", "混音 · 第 3 集", "混音师", "本机 · DSH 原生 Agent", "5 分钟前", "压 BGM 音量", 10],
      ["ses_sound_02", "ws_sound", "配音 · 第 3 集", "配音导演", "远端 · 待命中", "2 小时前", "等第 3 场重录", 20],
    ];
    for (const [uid, stream, title, role, device, last, doing, sort] of sessions) {
      insertRow(db, "sf_art_v3_sessions", {
        session_uid: uid,
        project_key: SAMPLE1_PROJECT_KEY,
        stream_id: stream,
        title,
        role_label: role,
        device_agent_label: device,
        last_active_text: last,
        doing_text: doing,
        sort_order: sort,
        created_at: created,
      });
    }

    const krs: Array<Record<string, Cell>> = [
      {
        kr_id: "kr_video_v3", project_key: SAMPLE1_PROJECT_KEY, title: "第 3 集 V3 初剪 · 42 秒",
        kind: "video", status: "pending_acceptance", stream_id: "ws_visual", owner_agent_name: "剪辑阿剪",
        current_version_id: "ver_video_v3", thumbnail_url: mediaUrl("kr_video_v3_poster.png"),
        summary_text: "V3 初剪 42 秒 · 1280×720 · 24fps，待你验收", sort_order: 10,
        created_at: "2026-12-22T09:30:00.000Z", updated_at: updated,
      },
      {
        kr_id: "kr_xlsx_story", project_key: SAMPLE1_PROJECT_KEY, title: "第 3 集分镜与台词对照表",
        kind: "xlsx", status: "pending_acceptance", stream_id: "ws_script", owner_agent_name: "分镜师老白",
        current_version_id: "ver_xlsx_v1", summary_text: "2 个 sheet · 分镜表 / 台词表 · 首行冻结",
        sort_order: 20, created_at: "2026-12-22T14:00:00.000Z", updated_at: updated,
      },
      {
        kr_id: "kr_markdown_setting", project_key: SAMPLE1_PROJECT_KEY, title: "场景设定与色彩脚本",
        kind: "markdown", status: "delivered", stream_id: "ws_visual", owner_agent_name: "美术指导阿蓝",
        current_version_id: "ver_md_v1", thumbnail_url: mediaUrl("scene_setting_01.png"),
        summary_text: "Markdown · 含 2 张设定图 · 4 条待办", sort_order: 30,
        created_at: "2026-12-22T11:20:00.000Z", updated_at: updated,
      },
      {
        kr_id: "kr_image_character", project_key: SAMPLE1_PROJECT_KEY, title: "角色立绘设定稿 V2",
        kind: "image", status: "pending_acceptance", stream_id: "ws_visual", owner_agent_name: "美术指导阿蓝",
        current_version_id: "ver_image_v2", thumbnail_url: mediaUrl("kr_image_character_v2.png"),
        summary_text: "720×960 · 几何渐变设定稿 · 支持框选批注", sort_order: 40,
        created_at: "2026-12-22T16:10:00.000Z", updated_at: updated,
      },
      {
        kr_id: "kr_zip_package", project_key: SAMPLE1_PROJECT_KEY, title: "第 2 集成片资料包",
        kind: "zip_pdf", status: "delivered", stream_id: "ws_visual", owner_agent_name: "资料管理员老周",
        current_version_id: "ver_zip_v1", summary_text: "ZIP · 4 个条目 · 内附 PDF 分镜稿", sort_order: 50,
        created_at: "2026-12-22T18:00:00.000Z", updated_at: updated,
      },
      {
        kr_id: "kr_episode1_accepted", project_key: SAMPLE1_PROJECT_KEY, title: "第 1 集已验收成片",
        kind: "video", status: "accepted", stream_id: "ws_visual", owner_agent_name: "剪辑阿剪",
        current_version_id: "ver_episode1_v2", thumbnail_url: mediaUrl("episode1_poster.png"),
        summary_text: "已验收 · 60 秒 · 第 1 集成片", accepted_actor: "owner",
        accepted_at: "2026-12-21T16:40:00.000Z", accepted_comment: "第 1 集节奏稳，可以定稿。",
        sort_order: 60, created_at: "2026-12-20T08:00:00.000Z", updated_at: "2026-12-21T16:40:00.000Z",
      },
      {
        kr_id: "kr_test_draft", project_key: SAMPLE1_PROJECT_KEY, title: "测试草稿 KR",
        kind: "markdown", status: "delivered", stream_id: "ws_script", owner_agent_name: "编剧阿纸",
        current_version_id: "ver_draft_v1", summary_text: "测试草稿，用于演示移除与恢复",
        sort_order: 70, created_at: "2026-12-23T09:00:00.000Z", updated_at: updated,
      },
    ];
    for (const row of krs) insertRow(db, "sf_art_v3_krs", row);

    const versions: Array<Record<string, Cell>> = [
      { version_id: "ver_video_v1", kr_id: "kr_video_v3", label: "V1", snapshot_url: mediaUrl("kr_video_v1.mp4"), poster_url: mediaUrl("kr_video_v3_poster.png"), created_at: "2026-12-20T10:00:00.000Z", change_note: "初剪第一版：42 秒骨架", sort_order: 1 },
      { version_id: "ver_video_v2", kr_id: "kr_video_v3", label: "V2", snapshot_url: mediaUrl("kr_video_v2.mp4"), poster_url: mediaUrl("kr_video_v3_poster.png"), created_at: "2026-12-21T15:20:00.000Z", change_note: "补第 2 场转场与片头字幕", sort_order: 2 },
      { version_id: "ver_video_v3", kr_id: "kr_video_v3", label: "V3", snapshot_url: mediaUrl("kr_video_v3.mp4"), poster_url: mediaUrl("kr_video_v3_poster.png"), created_at: "2026-12-22T09:30:00.000Z", change_note: "按上一轮意见调整开场与牌匾", sort_order: 3 },
      { version_id: "ver_xlsx_v1", kr_id: "kr_xlsx_story", label: "V1", snapshot_url: mediaUrl("kr_xlsx_story.csv"), created_at: "2026-12-22T14:00:00.000Z", change_note: "初版对照表", sort_order: 1, sheets_json: JSON.stringify(SAMPLE1_SHEETS) },
      { version_id: "ver_md_v1", kr_id: "kr_markdown_setting", label: "V1", snapshot_url: mediaUrl("scene_setting_01.png"), created_at: "2026-12-22T11:20:00.000Z", change_note: "加入色彩脚本与两张场景图", sort_order: 1, markdown_text: SAMPLE1_MARKDOWN_TEXT, extra_json: JSON.stringify({ imageUrls: SAMPLE1_IMAGE_URLS }) },
      { version_id: "ver_image_v1", kr_id: "kr_image_character", label: "V1", snapshot_url: mediaUrl("kr_image_character_v1.png"), poster_url: mediaUrl("kr_image_character_v1.png"), created_at: "2026-12-20T16:30:00.000Z", change_note: "第一版线稿", sort_order: 1 },
      { version_id: "ver_image_v2", kr_id: "kr_image_character", label: "V2", snapshot_url: mediaUrl("kr_image_character_v2.png"), poster_url: mediaUrl("kr_image_character_v2.png"), created_at: "2026-12-22T16:10:00.000Z", change_note: "按意见重绘袖口纹样", sort_order: 2 },
      { version_id: "ver_zip_v1", kr_id: "kr_zip_package", label: "V1", snapshot_url: mediaUrl("episode2_package.zip"), created_at: "2026-12-22T18:00:00.000Z", change_note: "第 2 集资料包归档", sort_order: 1, zip_tree_json: JSON.stringify(SAMPLE1_ZIP_TREE), extra_json: JSON.stringify({ pdfUrl: mediaUrl("episode2_package.pdf") }) },
      { version_id: "ver_episode1_v1", kr_id: "kr_episode1_accepted", label: "V1", snapshot_url: mediaUrl("episode1_final.mp4"), poster_url: mediaUrl("episode1_poster.png"), created_at: "2026-12-20T08:00:00.000Z", change_note: "第 1 集初版", sort_order: 1 },
      { version_id: "ver_episode1_v2", kr_id: "kr_episode1_accepted", label: "V2", snapshot_url: mediaUrl("episode1_final.mp4"), poster_url: mediaUrl("episode1_poster.png"), created_at: "2026-12-21T16:00:00.000Z", change_note: "按验收意见调整片尾", sort_order: 2 },
      { version_id: "ver_draft_v1", kr_id: "kr_test_draft", label: "V1", snapshot_url: mediaUrl("test_draft.md"), created_at: "2026-12-23T09:00:00.000Z", change_note: "草稿", sort_order: 1, markdown_text: "# 测试草稿\n\n这是一条用于演示移除与恢复的测试草稿。\n" },
    ];
    for (const row of versions) insertRow(db, "sf_art_v3_versions", row);

    const annotations: Array<Record<string, Cell>> = [
      { annotation_id: "ann_video_v3_time_1250", kr_id: "kr_video_v3", version_id: "ver_video_v3", kind: "time", start_sec: 12.5, body: "开场黑场太长，前 2 秒要见人物眼睛", mentions_json: "[]", created_at: "2026-12-22T10:05:00.000Z", verified_by_owner: 0, sort_order: 1 },
      { annotation_id: "ann_video_v3_range_2400", kr_id: "kr_video_v3", version_id: "ver_video_v3", kind: "range", start_sec: 24, end_sec: 26.5, region_json: JSON.stringify({ x: 0.32, y: 0.26, w: 0.32, h: 0.18 }), body: "此处牌匾字有 AI 乱码，重绘", mentions_json: "[]", created_at: "2026-12-22T10:06:00.000Z", verified_by_owner: 0, sort_order: 2 },
      { annotation_id: "ann_video_v3_text_bgm", kr_id: "kr_video_v3", version_id: "ver_video_v3", kind: "text", body: "BGM 在第 30 秒盖过人声", mentions_json: "[]", created_at: "2026-12-22T10:07:00.000Z", verified_by_owner: 0, sort_order: 3 },
      { annotation_id: "ann_image_v2_cuff", kr_id: "kr_image_character", version_id: "ver_image_v2", kind: "range", region_json: JSON.stringify({ x: 0.58, y: 0.68, w: 0.22, h: 0.14 }), body: "袖口纹样改成云雷纹", mentions_json: "[]", created_at: "2026-12-22T16:20:00.000Z", verified_by_owner: 0, sort_order: 1 },
    ];
    for (const row of annotations) insertRow(db, "sf_art_v3_annotations", row);

    const assets: Array<Record<string, Cell>> = [
      { entry_id: "asset_script_final", project_key: SAMPLE1_PROJECT_KEY, file_name: "第3集台词本-终稿.md", relative_dir: "剧本与台词/第3集/", workspace_label: "编剧阿纸 · 本机工作区", size_text: "12.4 KB", edited_by_user: 0, content_text: "# 第 3 集台词本（终稿）\n\n## 第 1 场 · 雨夜古街\n\n少年：这城里，从不过节。\n少年：谁在叫我？\n\n## 第 2 场 · 祠堂内景\n\n少女：拿着，别回头。\n少年：下一站，城隍庙。\n", sort_order: 10, updated_at: updated },
      { entry_id: "asset_setting_md", project_key: SAMPLE1_PROJECT_KEY, file_name: "场景设定与色彩脚本.md", relative_dir: "画面与镜头/场景设定/", workspace_label: "美术指导阿蓝 · 本机工作区", size_text: "8.1 KB", edited_by_user: 0, content_text: SAMPLE1_MARKDOWN_TEXT, kr_id: "kr_markdown_setting", sort_order: 20, updated_at: updated },
      { entry_id: "asset_shot_table", project_key: SAMPLE1_PROJECT_KEY, file_name: "第3集分镜表.csv", relative_dir: "画面与镜头/分镜/", workspace_label: "分镜师老白 · 本机工作区", size_text: "3.2 KB", edited_by_user: 0, content_text: "镜号,景别,画面描述,台词,时长(s),备注\n1,特写,黑场渐亮，少年睁眼,（无）,2.0,开场\n2,全景,雨夜古街，灯笼摇晃,这城里，从不过节。,4.5,\n", kr_id: "kr_xlsx_story", sort_order: 30, updated_at: updated },
      { entry_id: "asset_sound_notes", project_key: SAMPLE1_PROJECT_KEY, file_name: "第3集混音笔记.txt", relative_dir: "声音与混音/第3集/", workspace_label: "混音师小满 · 本机工作区", size_text: "2.6 KB", edited_by_user: 0, content_text: "第 3 集混音笔记\n\n- 第 30 秒 BGM 偏大，人声要拉高 3dB\n- 第 24-26.5 秒牌匾镜头底噪偏高\n", sort_order: 40, updated_at: updated },
      { entry_id: "asset_episode1_notes", project_key: SAMPLE1_PROJECT_KEY, file_name: "第1集验收意见.md", relative_dir: "画面与镜头/第1集/", workspace_label: "剪辑阿剪 · 本机工作区", size_text: "1.1 KB", edited_by_user: 0, content_text: "# 第 1 集验收意见\n\n- 第 1 集节奏稳，可以定稿。\n- 片尾字幕再对齐一遍。\n", kr_id: "kr_episode1_accepted", sort_order: 50, updated_at: updated },
    ];
    for (const row of assets) {
      const content = String(row.content_text ?? "");
      row.content_sha256 = sha256(content);
      insertRow(db, "sf_art_v3_assets", row);
    }

    insertRow(db, "sf_art_v3_meta", { key: "media_mode", value: mediaMode });
    insertRow(db, "sf_art_v3_meta", { key: "schema_version", value: "sf-art-v3-sample-1" });
  });

  return {
    projectKey: SAMPLE1_PROJECT_KEY,
    krs: 7,
    streams: 3,
    sessions: 6,
    annotations: 4,
    mediaMode,
  };
}
