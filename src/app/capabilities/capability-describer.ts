/**
 * W2-B K4 — capability auto discovery and plain-language parameter summaries.
 *
 * The host tool/function registry is injected as a plain `listToolSchemas` port so this module
 * never touches Cordis or any live service itself. Discovery turns each visible host tool into a
 * catalog item a person can read: a Chinese name, what it is for, its risk level and a
 * plain-language parameter table generated from the same frozen JSON schema snapshot.
 *
 * Internal and dangerous executor tools must never leak into the catalog by accident: a tool is
 * filtered out when it is explicitly internal/private/debug, is an executor/dangerous tool, or
 * when its name clearly looks like an internal evaluator/shell/admin tool. Filtered entries are
 * reported only as counts/reasons, never as catalog items.
 */

export type CapabilityRiskLevel = "L0" | "L1" | "L2";

/** Minimal shape of a host tool schema row as returned by the injected registry port. */
export interface HostToolSchemaLike {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown> | null;
  readonly parameters?: Record<string, unknown> | null;
  readonly riskLevel?: string;
  readonly readOnly?: boolean;
  readonly readonly?: boolean;
  readonly dangerous?: boolean;
  readonly internal?: boolean;
  readonly private?: boolean;
  readonly debug?: boolean;
  readonly executor?: boolean;
  readonly category?: string;
  readonly visibility?: string;
  readonly source?: string;
  readonly tags?: readonly string[];
}

export interface ParameterHumanEntry {
  /** Field name exactly as the tool receives it. */
  readonly name: string;
  /** A person-facing label (the schema's title, or the field name when no title exists). */
  readonly labelZh: string;
  /** Human type: 文字 / 数字 / 是或否 / 选项 / 列表 / 一组设置. */
  readonly typeZh: string;
  readonly required: boolean;
  /** The schema description; a neutral "未写说明" when the schema has none. */
  readonly descriptionZh: string;
  readonly choices?: readonly string[];
  /** A count-only note for nested structures; nested values are never echoed. */
  readonly nestedFieldCount?: number;
}

export interface ParameterSummary {
  readonly total: number;
  readonly requiredCount: number;
  readonly optionalCount: number;
  readonly undocumentedCount: number;
  readonly truncated: boolean;
  readonly entries: readonly ParameterHumanEntry[];
  /** One plain sentence for the approval card; no raw values. */
  readonly text: string;
}

export interface CapabilityCatalogItem {
  /** Stable capability id exposed by this describer (not a host internal tool name). */
  readonly capabilityId: string;
  readonly toolName: string;
  readonly nameZh: string;
  readonly purposeZh: string;
  readonly riskLevel: CapabilityRiskLevel;
  readonly riskReasonZh: string;
  readonly parameterSummary: ParameterSummary;
  readonly source: "host_tool";
}

export interface CapabilityCatalogView {
  readonly generatedAt: string;
  readonly discoveredCount: number;
  readonly filteredCount: number;
  readonly filteredReasons: readonly string[];
  readonly items: readonly CapabilityCatalogItem[];
}

export interface CapabilityDescriberOptions {
  /** The only host registry dependency: returns every host tool schema visible right now. */
  readonly listToolSchemas: () =>
    | readonly HostToolSchemaLike[]
    | Promise<readonly HostToolSchemaLike[]>;
  readonly now?: () => string;
}

const MAX_PARAMETER_ENTRIES = 30;
const MAX_CHOICE_TEXT = 12;
const INTERNAL_TAGS = new Set(["internal", "private", "debug", "hidden", "system"]);
const EXECUTOR_TAGS = new Set(["executor", "dangerous", "danger", "shell", "bash", "exec", "eval", "admin"]);
const INTERNAL_NAME_RE =
  /(?:^__|^_(?!_)|(?:^|[._-])(?:internal|debug|eval|shell|bash|exec|admin|dangerous?)(?:[._-]|$))/i;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function pluralTypeZh(node: Record<string, unknown>): string {
  const rawType = node.type;
  const type = typeof rawType === "string" ? rawType : Array.isArray(rawType) ? rawType.join("|") : "";
  switch (type) {
    case "string": return "文字";
    case "number":
    case "integer": return "数字";
    case "boolean": return "是/否";
    case "array": return "列表";
    case "object": return "一组设置";
    case "null": return "空值";
    default: return type ? `未知类型（${type.slice(0, 24)}）` : "未标注类型";
  }
}

function choiceValues(node: Record<string, unknown>): readonly string[] | undefined {
  const raw = node.enum ?? node.const;
  if (!Array.isArray(raw)) {
    if (raw === undefined) return undefined;
    const text = typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean" ? String(raw) : "";
    return text ? [text] : undefined;
  }
  const values = raw
    .filter((value) => value === null || ["string", "number", "boolean"].includes(typeof value))
    .map((value) => String(value));
  return values.length > 0 ? values.slice(0, MAX_CHOICE_TEXT) : undefined;
}

function describeOne(name: string, node: Record<string, unknown>, required: boolean): ParameterHumanEntry {
  const nested = asRecord(node.properties);
  const items = asRecord(node.items);
  const choices = choiceValues(node);
  const description = asText(node.description);
  return {
    name,
    labelZh: asText(node.title) || name,
    typeZh: pluralTypeZh(node),
    required,
    descriptionZh: description || "未写说明，请按字段名判断",
    ...(choices ? { choices } : {}),
    ...(nested ? { nestedFieldCount: Object.keys(nested).length }
      : items && asRecord(items.properties) ? { nestedFieldCount: Object.keys(asRecord(items.properties)!).length } : {}),
  };
}

/**
 * Generate a plain-language parameter description table from a JSON schema node (or the host
 * `parameters` object directly). It never echoes default values and only reports nested
 * structures by field count. Unknown fields are reported as counts, not as raw values.
 */
export function describeParameters(schema: unknown): ParameterSummary {
  const root = asRecord(schema);
  const properties = root ? asRecord(root.properties) : null;
  if (!root || !properties) {
    return { total: 0, requiredCount: 0, optionalCount: 0, undocumentedCount: 0, truncated: false, entries: [], text: "无参数" };
  }
  const requiredRaw = Array.isArray(root.required) ? root.required : [];
  const requiredSet = new Set(requiredRaw.filter((value): value is string => typeof value === "string"));
  const names = Object.keys(properties);
  const truncated = names.length > MAX_PARAMETER_ENTRIES;
  const shown = names.slice(0, MAX_PARAMETER_ENTRIES);
  const entries = shown.map((name) => describeOne(name, asRecord(properties[name]) ?? {}, requiredSet.has(name)));
  const requiredCount = entries.filter((entry) => entry.required).length;
  const undocumentedCount = entries.filter((entry) => entry.descriptionZh === "未写说明，请按字段名判断").length;
  const labels = entries.slice(0, 8).map((entry) => `${entry.labelZh}${entry.required ? "（必填）" : ""}`).join("、");
  const text = entries.length === 0
    ? "无参数"
    : `共 ${names.length} 个参数，其中必填 ${requiredCount} 个：${labels}${names.length > 8 ? " 等" : ""}`;
  return {
    total: names.length,
    requiredCount,
    optionalCount: names.length - requiredCount,
    undocumentedCount,
    truncated,
    entries,
    text,
  };
}

/** Returns null when the tool is safe to show, or a short machine reason when it must be filtered. */
export function toolFilterReason(schema: HostToolSchemaLike): string | null {
  if (schema.internal === true || schema.private === true || schema.debug === true) return "internal";
  if (schema.visibility === "internal" || schema.visibility === "private") return "internal_visibility";
  if (schema.executor === true || schema.category === "external_executor" || schema.source === "external_executor") {
    return "executor";
  }
  if (schema.dangerous === true) return "dangerous";
  const tags = Array.isArray(schema.tags) ? schema.tags.map((tag) => String(tag).toLowerCase()) : [];
  if (tags.some((tag) => INTERNAL_TAGS.has(tag))) return "internal_tag";
  if (tags.some((tag) => EXECUTOR_TAGS.has(tag))) return "executor_tag";
  if (INTERNAL_NAME_RE.test(schema.name)) return "internal_name";
  return null;
}

function normalizeRiskLevel(schema: HostToolSchemaLike): { riskLevel: CapabilityRiskLevel; reason: string } {
  const explicit = typeof schema.riskLevel === "string" && /^L[012]$/.test(schema.riskLevel)
    ? schema.riskLevel as CapabilityRiskLevel
    : null;
  if (explicit) return { riskLevel: explicit, reason: `能力标明的风险等级为 ${explicit}` };
  if (schema.dangerous === true || (schema.tags ?? []).some((tag) => EXECUTOR_TAGS.has(String(tag).toLowerCase()))) {
    return { riskLevel: "L2", reason: "标记为危险或外部执行器，需要人工确认" };
  }
  if (schema.readOnly === true || schema.readonly === true) {
    return { riskLevel: "L0", reason: "只读操作，不改动内容" };
  }
  return { riskLevel: "L1", reason: "未声明只读，按可能改动内容处理" };
}

/** Pure assembly used by CapabilityDescriber.listCapabilities and by callers with a snapshot. */
export function buildCapabilityCatalog(
  schemas: readonly HostToolSchemaLike[],
  generatedAt: string = new Date().toISOString(),
): CapabilityCatalogView {
  const items: CapabilityCatalogItem[] = [];
  const filteredReasons: string[] = [];
  let filteredCount = 0;
  for (const schema of Array.isArray(schemas) ? schemas : []) {
    if (!schema || typeof schema.name !== "string" || schema.name.trim().length === 0) continue;
    const reason = toolFilterReason(schema);
    if (reason) {
      filteredCount += 1;
      filteredReasons.push(reason);
      continue;
    }
    const description = asText(schema.description);
    const risk = normalizeRiskLevel(schema);
    items.push({
      capabilityId: `host_tool:${schema.name}`,
      toolName: schema.name,
      nameZh: asText(schema.title) || schema.name,
      purposeZh: description || "暂无用途说明，请勿授权",
      riskLevel: risk.riskLevel,
      riskReasonZh: risk.reason,
      parameterSummary: describeParameters(schema.inputSchema ?? schema.parameters ?? undefined),
      source: "host_tool",
    });
  }
  return { generatedAt, discoveredCount: Array.isArray(schemas) ? schemas.length : 0, filteredCount, filteredReasons, items };
}

export class CapabilityDescriber {
  private readonly listToolSchemas: CapabilityDescriberOptions["listToolSchemas"];
  private readonly now: () => string;

  constructor(options: CapabilityDescriberOptions) {
    if (!options || typeof options.listToolSchemas !== "function") {
      throw new TypeError("CapabilityDescriber requires a listToolSchemas port");
    }
    this.listToolSchemas = options.listToolSchemas;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** Call the injected host registry port and build the visible catalog. */
  async listCapabilities(): Promise<CapabilityCatalogView> {
    const schemas = await this.listToolSchemas();
    return buildCapabilityCatalog(Array.isArray(schemas) ? schemas : [], this.now());
  }

  /** Plain-language parameter table for one item (uses the same snapshot shape as discovery). */
  describeParameters(schema: unknown): ParameterSummary {
    return describeParameters(schema);
  }

  /** Find one visible catalog item by its capability id (or raw tool name). */
  async getCapability(capabilityId: string): Promise<CapabilityCatalogItem | null> {
    const view = await this.listCapabilities();
    return view.items.find((item) => item.capabilityId === capabilityId || item.toolName === capabilityId) ?? null;
  }
}
