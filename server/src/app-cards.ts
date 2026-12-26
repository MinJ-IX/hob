// 市场应用安装确认卡（install_market_app）与应用环境变量工具三件套（show_app_env / update_app_env / request_app_secrets）。
// 所有敏感值仅在内存短暂中转写入 secrets.json，绝不写入 CardRecord、cards.json、总线事件、日志或模型上下文。
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { t } from "../../shared/i18n.ts";
import type {
  AppConfigValue,
  AppCustomEnvInput,
  AppEnvCardField,
  AppEnvCardSpec,
  AppEnvFrozenField,
  AppInstallCardSpec,
  AppInstallFrozenField,
  AppInstallSnapshot,
  Card,
  CardActionRequest,
  CardRecord,
  Place,
} from "../../shared/types.ts";
import {
  AppMissingConfigError,
  MAX_ENV_VALUE_BYTES,
  appConfigSecretKey,
  appCustomEnvSecretKey,
  assertAllowedAppEnvKey,
  collectSecretFragments,
  formatConfigEnvValue,
  isEmptyConfigValue,
  loadAppConfigSchema,
  manifestDir,
  normalizeAndValidateFieldValue,
  publicFieldView,
  redactSecrets,
} from "./app-env.ts";
import {
  checkMinHobVersion,
  computeAppDirSnapshot,
  installMarketApp,
  resolveCatalogEntry,
  verifyStarted,
} from "./app-market.ts";
import type { AppRecord } from "./apps.ts";
import { publicCardRecord } from "./cards.ts";
import { newId } from "./ids.ts";
import { placeFields, placeOf, samePlace } from "./place.ts";
import { OFFICIAL_SOURCE } from "./plugin-sources.ts";
import type { HobRuntime } from "./runtime.ts";
import { readSecrets } from "./secrets.ts";

export interface AppCardActionResult {
  status: number;
  body: unknown;
}

const STATUS_TEXT = { running: "运行中", stopped: "已停止", failed: "出错停下" } as const;

function ok(text: string, details?: unknown) {
  return { content: [{ type: "text" as const, text }], details };
}

function fail(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined, isError: true };
}

function endTurn(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined, terminate: true as const };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function nextCardVersion(record: Pick<CardRecord, "version">): number {
  return (typeof record.version === "number" && Number.isFinite(record.version) && record.version >= 1 ? Math.floor(record.version) : 0) + 1;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function ownedApp(runtime: HobRuntime, assistantId: string, rawId: unknown): AppRecord {
  const id = typeof rawId === "string" ? rawId.trim() : "";
  if (!id) throw new Error("请提供应用 id（app）。");
  const rec = runtime.apps.get(id);
  if (!rec) throw new Error(`没有 id 为「${id}」的应用，先用 show_app 看列表。`);
  if (!runtime.apps.manageable(assistantId).some((item) => item.id === rec.id)) {
    throw new Error(`「${rec.name}」（${rec.id}）不是你的应用，不能查看或修改它的配置。`);
  }
  return rec;
}

function sameSnapshot(a: AppInstallSnapshot, b: AppInstallSnapshot): boolean {
  return (
    a.sourceId === b.sourceId &&
    a.sourceUrl === b.sourceUrl &&
    a.appId === b.appId &&
    a.version === b.version &&
    a.run === b.run &&
    a.setup === b.setup &&
    a.web === b.web &&
    a.autostart === b.autostart &&
    a.configDigest === b.configDigest &&
    a.treeSha256 === b.treeSha256
  );
}

function buildInstallSummaryCard(spec: AppInstallCardSpec): Card {
  const sourceDesc = spec.official ? t("官方仓库") : `${t("第三方来源")}（${spec.sourceName}）`;
  const kindDesc = spec.web ? t("带网页") : t("后台运行");
  const lines = [
    `${spec.appName}（${spec.appId}）· v${spec.version} · ${kindDesc}`,
    `${t("来源")}：${sourceDesc}`,
    `${t("装到哪个助手下")}：${spec.assistantName}`,
  ];
  if (spec.fields.length) {
    lines.push(`${t("配置项")}：${spec.fields.map((f) => f.field.title?.trim() || f.key).join("、")}`);
  }
  return {
    schema: "2.0",
    header: {
      title: t("安装市场应用：{name}", { name: spec.appName }),
      subtitle: spec.reason?.trim() || spec.description,
    },
    body: {
      elements: [
        { tag: "markdown", content: lines.join("\n") },
        {
          tag: "button",
          text: t("取消"),
          type: "default",
          behaviors: [{ type: "callback", value: { kind: "cancel" } }],
        },
        {
          tag: "button",
          text: t("确认安装"),
          type: "primary_filled",
          behaviors: [{ type: "callback", value: { kind: "install" } }],
        },
      ],
    },
  };
}

function buildEnvSummaryCard(spec: AppEnvCardSpec): Card {
  const names = spec.fields.map((f) => `${f.title}（${f.key}）`).join("、");
  return {
    schema: "2.0",
    header: {
      title: t("配置应用环境变量：{name}", { name: spec.appName }),
      subtitle: spec.reason,
    },
    body: {
      elements: [
        { tag: "markdown", content: `${t("应用名称")}：${spec.appName}（${spec.appId}）\n${t("配置项")}：${names}` },
        {
          tag: "button",
          text: t("取消"),
          type: "default",
          behaviors: [{ type: "callback", value: { kind: "cancel" } }],
        },
        {
          tag: "button",
          text: spec.wasRunning ? t("保存并重启") : spec.defaultStartAfterSave ? t("保存并启动") : t("保存"),
          type: "primary_filled",
          behaviors: [{ type: "callback", value: { kind: "save" } }],
        },
      ],
    },
  };
}

// ---------- 并发防重入与在途追踪（按 HobRuntime 隔离） ----------

interface InFlightEntry {
  jobId?: string;
  done: Promise<void>;
  resolve: () => void;
}

const inFlightByRuntime = new WeakMap<HobRuntime, Map<string, InFlightEntry>>();

function runtimeInFlight(runtime: HobRuntime): Map<string, InFlightEntry> {
  let map = inFlightByRuntime.get(runtime);
  if (!map) {
    map = new Map();
    inFlightByRuntime.set(runtime, map);
  }
  return map;
}

function acquireInFlight(runtime: HobRuntime, cardId: string, jobId?: string): (() => void) | null {
  const map = runtimeInFlight(runtime);
  if (map.has(cardId)) return null;
  let resolve!: () => void;
  const done = new Promise<void>((res) => { resolve = res; });
  map.set(cardId, { jobId, done, resolve });
  return () => {
    map.delete(cardId);
    resolve();
  };
}

export function isAppCardInFlight(runtime: HobRuntime, cardId: string): boolean {
  return runtimeInFlight(runtime).has(cardId);
}

export async function waitInFlightAppCards(runtime: HobRuntime, jobId: string): Promise<void> {
  const pending = [...runtimeInFlight(runtime).values()]
    .filter((entry) => entry.jobId === jobId)
    .map((entry) => entry.done);
  if (pending.length) await Promise.allSettled(pending);
}

async function finishCardAndDeliver(
  runtime: HobRuntime,
  answered: CardRecord,
  jobId: string | undefined,
  reply: string,
): Promise<CardRecord> {
  const now = new Date().toISOString();
  if (jobId) {
    const finalRecord: CardRecord = { ...answered, updatedAt: now };
    runtime.store.saveCard(finalRecord);
    const pub = publicCardRecord(finalRecord);
    runtime.bus.emit({ type: "card", card: pub });
    runtime.jobs.resolveCardWait(jobId, finalRecord.id, reply);
    return pub;
  }
  const withPending: CardRecord = {
    ...answered,
    pendingDelivery: { id: newId("cev-"), text: reply, createdAt: now },
    updatedAt: now,
  };
  runtime.store.saveCard(withPending);
  const pub = publicCardRecord(withPending);
  runtime.bus.emit({ type: "card", card: pub });
  await runtime.router.deliverCardAnswer(withPending.id);
  return pub;
}

/** 将某张未完成的应用安装/配置卡置为 expired 并广播。 */
export function expireAppCard(runtime: HobRuntime, cardId: string, reason: string): CardRecord | undefined {
  const record = runtime.store.card(cardId);
  if (!record || record.status !== "open") return undefined;
  const now = new Date().toISOString();
  let next: CardRecord;
  if (record.appInstall) {
    next = {
      ...record,
      version: nextCardVersion(record),
      status: "done",
      processing: undefined,
      feedback: { unavailable: reason },
      appInstall: { ...record.appInstall, outcome: "expired", resultSummary: reason },
      updatedAt: now,
    };
  } else if (record.appEnv) {
    next = {
      ...record,
      version: nextCardVersion(record),
      status: "done",
      processing: undefined,
      feedback: { unavailable: reason },
      appEnv: { ...record.appEnv, outcome: "expired", resultSummary: reason },
      updatedAt: now,
    };
  } else {
    return undefined;
  }
  runtime.store.saveCard(next);
  const pub = publicCardRecord(next);
  runtime.bus.emit({ type: "card", card: pub });
  return pub;
}

/** 删除应用时自动过期所有指向该应用的未完成 appEnv 安全配置卡。 */
export function expireAppEnvCardsForApp(runtime: HobRuntime, appId: string): number {
  let count = 0;
  for (const card of runtime.store.cards()) {
    if (card.status !== "open" || card.appEnv?.appId !== appId) continue;
    if (isAppCardInFlight(runtime, card.id)) continue;
    if (expireAppCard(runtime, card.id, t("应用已不存在"))) count += 1;
  }
  return count;
}

/** 任务停止/结束/重启恢复时自动过期该任务发起的所有未完成 appInstall/appEnv 卡片。 */
export function expireAppCardsForJob(
  runtime: HobRuntime,
  jobId?: string,
  options?: { skipInFlight?: boolean; reason?: string },
): number {
  let count = 0;
  const reason = options?.reason ?? t("关联任务已结束，本次确认已失效");
  for (const card of runtime.store.cards()) {
    if (card.status !== "open") continue;
    const cardJobId = card.appInstall?.jobId ?? card.appEnv?.jobId;
    if (!cardJobId) continue;
    if (jobId !== undefined && cardJobId !== jobId) continue;
    if (options?.skipInFlight && isAppCardInFlight(runtime, card.id)) continue;
    if (expireAppCard(runtime, card.id, reason)) count += 1;
  }
  return count;
}

// ============================================================================
// 工具 1：install_market_app
// ============================================================================

export function installMarketAppTool(
  runtime: HobRuntime,
  assistantId: string,
  place: Place | undefined,
  jobId?: string,
): ToolDefinition<any, any> {
  return {
    name: "install_market_app",
    label: "安装市场应用",
    description: "在对话中发起市场应用安装确认卡，由用户核对来源、启动命令和配置后确认安装（不会静默安装）。可预填非敏感配置项，禁止传入任何敏感项（sensitive: true）或文件项（file），这些由用户在确认卡中亲自填写。",
    parameters: Type.Object({
      appId: Type.String({ description: "市场应用 id（先用 search_market_apps 查看）" }),
      source: Type.Optional(Type.String({ description: "市场来源 id；多个来源有同名应用时必填" })),
      values: Type.Optional(Type.Record(Type.String(), Type.Unknown(), {
        description: "可选，预填的非敏感配置项（键名照 app.json config）。禁止传入任何 sensitive 为 true 的敏感配置项或 file 类型项，这类项由用户在确认卡中亲自填写。",
      })),
      start: Type.Optional(Type.Boolean({ description: "安装后是否立即启动；不填默认按应用清单的 autostart" })),
      reason: Type.Optional(Type.String({ description: "一句话说明安装用途，展示在确认卡上" })),
    }),
    execute: async (_callId: string, params: any, signal?: AbortSignal) => {
      try {
        const appId = typeof params?.appId === "string" ? params.appId.trim() : "";
        if (!appId) return fail("请提供市场应用 id（appId）。先用 search_market_apps 查看。");
        const sourceId = typeof params?.source === "string" && params.source.trim() ? params.source.trim() : undefined;
        const reason = typeof params?.reason === "string" && params.reason.trim() ? params.reason.trim() : undefined;

        const sourcesApi = runtime.plugins.store.sources;
        await sourcesApi.open();

        // 1. 查找条目 + 解析清单
        const matches = sourcesApi.appCatalog().filter((item) => item.id === appId && (!sourceId || item.source === sourceId));
        if (!matches.length) {
          return fail(`市场里没有找到应用 ${appId}，先用 search_market_apps 查看。`);
        }
        if (!sourceId && matches.length > 1) {
          const candidates = matches.map((m) => `「${m.sourceName}」（source="${m.source}"）`).join("、");
          return fail(`多个市场来源都有应用「${appId}」：${candidates}。请传 source 指定要安装的来源。`);
        }
        const { entry, manifest } = resolveCatalogEntry(sourcesApi, appId, matches[0]!.source);

        // 2. 重复安装检查 & 重复待确认卡检查
        const assistant = runtime.store.assistant(assistantId);
        if (!assistant) return fail(`助手不存在：${assistantId}`);
        const duplicate = runtime.apps
          .list(assistantId)
          .find((rec) => rec.id === manifest.id || rec.source?.appId === manifest.id);
        if (duplicate) {
          return fail(`当前助手下已经装过同名应用「${duplicate.name}」（应用 id：${duplicate.id}），不能重复安装。`);
        }
        const openDup = runtime.store.cards().find(
          (c) =>
            c.status === "open" &&
            c.appInstall &&
            c.appInstall.assistantId === assistantId &&
            c.appInstall.sourceId === entry.source &&
            c.appInstall.appId === manifest.id &&
            samePlace(placeOf(c), place),
        );
        if (openDup) {
          return fail(`当前对话已经有一张等待确认的「${manifest.name}」安装确认卡，请等待用户处理或取消后再重新发起。`);
        }

        // 3. 兼容性检查
        checkMinHobVersion(manifest);

        // 4. 敏感项、文件项与禁用变量硬门禁
        const defs = manifest.config ?? {};
        const prefill: Record<string, AppConfigValue> = {};
        if (params?.values !== undefined) {
          if (!isPlainObject(params.values)) return fail("values 必须是键值对象。");
          for (const [key, rawVal] of Object.entries(params.values)) {
            assertAllowedAppEnvKey(key);
            if (!Object.hasOwn(defs, key)) {
              return fail(`未声明的配置项 ${key}。请先用 search_market_apps 查看该应用的配置项键名。`);
            }
            const field = defs[key]!;
            if (field.sensitive) {
              return fail(`配置项 ${key} 是敏感项，禁止通过工具参数传递。请移除该键后重新调用 install_market_app，用户在安装确认卡中亲自加密填写。`);
            }
            if (field.type === "file") {
              return fail(`配置项 ${key} 是文件类型，需由用户在安装确认卡中亲自选择上传，不能通过工具参数传递。`);
            }
            if (rawVal === undefined || rawVal === null || rawVal === "") continue;
            const checked = normalizeAndValidateFieldValue(key, publicFieldView(field), rawVal, { allowMissing: true, coerceString: true, useDefault: true });
            if (!checked.ok) {
              return fail(`配置项 ${key} 预填值无效：${checked.error}`);
            }
            if (checked.value !== undefined) prefill[key] = checked.value;
          }
        }

        // 5. 生成防 TOCTOU 快照
        const srcMeta = sourcesApi.list().find((s) => s.id === entry.source);
        const sourceUrl = srcMeta?.url ?? "";
        const snapshot = computeAppDirSnapshot(entry, sourceUrl, manifest);

        const fieldEntries = Object.entries(defs).map(([key, f]) => ({ key, field: publicFieldView(f) }));
        const sortedFields = [
          ...fieldEntries.filter((e) => e.field.required),
          ...fieldEntries.filter((e) => !e.field.required),
        ];

        const spec: AppInstallCardSpec = {
          appId: manifest.id,
          appName: manifest.name,
          description: manifest.description,
          version: manifest.version,
          license: manifest.license,
          ...(manifest.homepage ? { homepage: manifest.homepage } : {}),
          sourceId: entry.source,
          sourceName: entry.sourceName,
          ...(entry.sourceSubtitle ? { sourceSubtitle: entry.sourceSubtitle } : {}),
          sourceUrl,
          official: entry.source === OFFICIAL_SOURCE,
          assistantId,
          assistantName: assistant.name,
          web: manifest.web,
          autostart: manifest.autostart,
          ...(manifest.run ? { run: manifest.run } : {}),
          ...(manifest.setup ? { setup: manifest.setup } : {}),
          ...(manifest.minHobVersion ? { minHobVersion: manifest.minHobVersion } : {}),
          ...(reason ? { reason } : {}),
          fields: sortedFields,
          ...(Object.keys(prefill).length ? { prefill } : {}),
          defaultStart: typeof params?.start === "boolean" ? params.start : manifest.autostart,
          snapshot,
          ...(jobId ? { jobId } : {}),
        };

        const record: CardRecord = {
          id: newId("c-"),
          owner: { type: "assistant", assistantId },
          appInstall: spec,
          ...placeFields(place),
          card: buildInstallSummaryCard(spec),
          status: "open",
          createdAt: new Date().toISOString(),
        };

        await runtime.router.addCard(assistantId, record, place);

        if (jobId) {
          const reply = await runtime.jobs.waitForCard(jobId, record.id, signal);
          return ok(reply, { cardId: record.id });
        }
        return endTurn(`已向用户发出安装市场应用「${manifest.name}」（${manifest.id} v${manifest.version}）的确认卡，这一轮先到这里；用户确认或取消后，结果会回到对话。`);
      } catch (error) {
        return fail(errorText(error));
      }
    },
  } as unknown as ToolDefinition<any, any>;
}

// ============================================================================
// 卡片提交处理 1：answerAppInstallCard
// ============================================================================

/** 统一处理应用安装/配置卡的取消与过期分支，写盘、广播并向关联会话投递结果。 */
async function finishAppCardOutcome(
  runtime: HobRuntime,
  record: CardRecord,
  outcome: "cancelled" | "expired",
  opts: {
    jobId?: string;
    modelReply: string;
    action?: Record<string, unknown>;
    buttonText?: string;
    uiReason?: string;
  },
): Promise<AppCardActionResult> {
  const cleanRecord = { ...record };
  delete cleanRecord.processing;
  if (outcome === "cancelled") delete cleanRecord.feedback;
  const specPatch = record.appInstall
    ? { appInstall: { ...record.appInstall, outcome, ...(opts.uiReason ? { resultSummary: opts.uiReason } : {}) } }
    : { appEnv: { ...record.appEnv!, outcome, ...(opts.uiReason ? { resultSummary: opts.uiReason } : {}) } };
  const next: CardRecord = {
    ...cleanRecord,
    version: nextCardVersion(record),
    status: "done",
    ...(outcome === "cancelled" ? { result: { action: opts.action ?? {}, buttonText: opts.buttonText ?? t("取消") } } : {}),
    ...(outcome === "expired" && opts.uiReason ? { feedback: { unavailable: opts.uiReason } } : {}),
    ...specPatch,
    updatedAt: new Date().toISOString(),
  };
  const pub = await finishCardAndDeliver(runtime, next, opts.jobId, opts.modelReply);
  return { status: 200, body: { card: pub } };
}

export async function answerAppInstallCard(
  runtime: HobRuntime,
  record: CardRecord,
  input: CardActionRequest,
): Promise<AppCardActionResult> {
  const spec = record.appInstall!;
  const release = acquireInFlight(runtime, record.id, spec.jobId);
  if (!release) {
    return { status: 409, body: { error: t("正在处理中，请稍候"), card: publicCardRecord(record) } };
  }

  try {
    const action = isPlainObject(input.action) ? input.action : {};
    const kind = typeof action.kind === "string" ? action.kind : "";

    // 取消分支
    if (kind === "cancel") {
      const buttonText = input.button_text || (typeof action.text === "string" ? action.text : undefined) || t("取消");
      return await finishAppCardOutcome(runtime, record, "cancelled", {
        jobId: spec.jobId,
        action,
        buttonText,
        modelReply: `用户取消了安装市场应用「${spec.appName}」（${spec.appId} v${spec.version}）。`,
      });
    }

    if (kind !== "install") {
      return { status: 400, body: { error: "无效的安装卡片操作" } };
    }

    // 关联任务存活检查
    if (spec.jobId && runtime.jobs.isStoppingOrEnded(spec.jobId)) {
      const reason = t("关联任务已结束，本次安装确认已失效");
      const expired = expireAppCard(runtime, record.id, reason);
      return { status: 409, body: { error: reason, card: expired ?? publicCardRecord(record) } };
    }

    // 防 TOCTOU 复核
    const expireWithNotice = (uiReason: string, modelReply: string): Promise<AppCardActionResult> =>
      finishAppCardOutcome(runtime, record, "expired", { jobId: spec.jobId, uiReason, modelReply });

    const sourcesApi = runtime.plugins.store.sources;
    let currentManifest;
    try {
      if (!spec.snapshot) throw new Error("缺少防篡改快照");
      const { entry, manifest } = resolveCatalogEntry(sourcesApi, spec.appId, spec.sourceId);
      const srcMeta = sourcesApi.list().find((s) => s.id === entry.source);
      const currentUrl = srcMeta?.url ?? "";
      const currentSnapshot = computeAppDirSnapshot(entry, currentUrl, manifest);
      if (!sameSnapshot(spec.snapshot, currentSnapshot)) {
        throw new Error("snapshot mismatch");
      }
      currentManifest = manifest;
    } catch {
      return await expireWithNotice(
        t("发卡后市场应用清单或文件已变动，本次确认已作废，请重新发起。"),
        `市场应用「${spec.appName}」（${spec.appId}）在确认期间清单或文件发生变动，安装已拒绝，请重新查询并发起。`,
      );
    }

    // 复核助手存在、未重复安装、兼容性
    const assistant = runtime.store.assistant(spec.assistantId);
    if (!assistant) {
      return await expireWithNotice(
        t("目标助手已不存在，本次安装确认已作废。"),
        `目标助手（${spec.assistantId}）已不存在，取消安装市场应用「${spec.appName}」。`,
      );
    }
    const existingDup = runtime.apps
      .list(spec.assistantId)
      .find((rec) => rec.id === currentManifest.id || rec.source?.appId === currentManifest.id);
    if (existingDup) {
      return await expireWithNotice(
        t("该助手下已安装同名应用，本次确认已作废。"),
        `助手「${assistant.name}」下已存在同名应用「${existingDup.name}」（${existingDup.id}），本次安装确认已作废。`,
      );
    }
    try {
      checkMinHobVersion(currentManifest);
    } catch (error) {
      const msg = errorText(error);
      return await expireWithNotice(msg, `安装市场应用「${spec.appName}」已拒绝：${msg}`);
    }

    // 表单值解析与字段级校验（纯内存，不落盘用户输入）
    const form = isPlainObject(input.form_value) ? input.form_value : {};
    const rawConfig = isPlainObject(form.config) ? form.config : {};
    const start = typeof form.start === "boolean" ? form.start : spec.defaultStart;

    const defs = currentManifest.config ?? {};
    const fieldErrors: Record<string, string> = {};
    const submittedSecrets: string[] = [];
    const validatedValues: Record<string, AppConfigValue> = {};

    for (const key of Object.keys(rawConfig)) {
      if (!Object.hasOwn(defs, key)) {
        return { status: 400, body: { error: t("未声明的配置项：{key}", { key }) } };
      }
      try {
        assertAllowedAppEnvKey(key);
      } catch (error) {
        fieldErrors[key] = errorText(error);
      }
    }

    for (const [key, field] of Object.entries(defs)) {
      if (fieldErrors[key]) continue;
      const rawVal = Object.hasOwn(rawConfig, key)
        ? rawConfig[key]
        : (!field.sensitive && spec.prefill && Object.hasOwn(spec.prefill, key) ? spec.prefill[key] : undefined);
      if (field.sensitive && rawVal !== undefined && rawVal !== null && rawVal !== "") {
        const formatted = formatConfigEnvValue(rawVal);
        if (formatted) submittedSecrets.push(formatted);
      }
      const checked = normalizeAndValidateFieldValue(key, publicFieldView(field), rawVal, { coerceString: true, useDefault: true });
      if (!checked.ok) {
        fieldErrors[key] = checked.error;
      } else if (checked.value !== undefined) {
        validatedValues[key] = checked.value;
      }
    }

    if (Object.keys(fieldErrors).length > 0) {
      const next: CardRecord = {
        ...record,
        version: nextCardVersion(record),
        feedback: { errors: fieldErrors },
        updatedAt: new Date().toISOString(),
      };
      runtime.store.saveCard(next);
      const pub = publicCardRecord(next);
      runtime.bus.emit({ type: "card", card: pub });
      return { status: 200, body: { card: pub } };
    }

    // 置 processing: true 推卡
    const processingRecord: CardRecord = {
      ...record,
      version: nextCardVersion(record),
      processing: true,
      feedback: undefined,
      updatedAt: new Date().toISOString(),
    };
    runtime.store.saveCard(processingRecord);
    runtime.bus.emit({ type: "card", card: publicCardRecord(processingRecord) });

    const secretFragments = collectSecretFragments(submittedSecrets);
    const redact = (text: string) => redactSecrets(text, secretFragments);

    let result;
    try {
      result = await installMarketApp(runtime, {
        appId: spec.appId,
        source: spec.sourceId,
        assistantId: spec.assistantId,
        values: validatedValues,
        start,
        place: placeOf(record),
      });
    } catch (error) {
      const safeErr = redact(errorText(error));
      const latest = runtime.store.card(record.id) ?? processingRecord;
      const failedTry: CardRecord = {
        ...latest,
        version: nextCardVersion(latest),
        processing: undefined,
        feedback: { toast: { type: "error", content: safeErr } },
        updatedAt: new Date().toISOString(),
      };
      runtime.store.saveCard(failedTry);
      const pub = publicCardRecord(failedTry);
      runtime.bus.emit({ type: "card", card: pub });
      return { status: 200, body: { card: pub } };
    }

    // 定格脱敏卡面
    const frozenFields: AppInstallFrozenField[] = spec.fields.map(({ key, field }) => {
      const hasVal = Object.hasOwn(validatedValues, key);
      const title = field.title?.trim() || key;
      if (field.sensitive) {
        return { key, title, sensitive: true, configured: hasVal };
      }
      const displayValue = hasVal ? formatConfigEnvValue(validatedValues[key]) : undefined;
      return {
        key,
        title,
        sensitive: false,
        ...(displayValue !== undefined ? { displayValue } : {}),
      };
    });

    const safeError = result.error ? redact(result.error) : undefined;
    const outcome = safeError ? "failed" : "installed";
    const summaryText = safeError
      ? safeError
      : start
        ? t("已安装并运行")
        : t("已安装（未启动）");
    const buttonText = input.button_text || (typeof action.text === "string" ? action.text : undefined) || t("确认安装");
    const latest = runtime.store.card(record.id) ?? processingRecord;
    const cleanLatest = { ...latest };
    delete cleanLatest.processing;
    delete cleanLatest.feedback;
    const answered: CardRecord = {
      ...cleanLatest,
      version: nextCardVersion(latest),
      status: "done",
      result: { action, buttonText },
      appInstall: {
        ...spec,
        outcome,
        installedAppId: result.app.id,
        startedAfterInstall: start,
        resultSummary: summaryText,
        frozenFields,
      },
      updatedAt: new Date().toISOString(),
    };

    const secretSavedCount = frozenFields.filter((f) => f.sensitive && f.configured).length;
    const secretNote = secretSavedCount > 0 ? `，其中 ${secretSavedCount} 项敏感配置已加密保存` : "";
    let reply: string;
    if (safeError) {
      reply = `用户确认安装了市场应用「${spec.appName}」（应用 id：${result.app.id}，来自 ${spec.sourceName} v${spec.version}${secretNote}），但准备或启动失败（当前状态：${STATUS_TEXT[result.app.status]}）：${safeError}。可用 show_app 查看日志排查。`;
    } else if (start) {
      const addrPart = result.app.web
        ? (result.app.url ? `，地址 ${result.app.url}` : result.app.unavailable ? `（${result.app.unavailable}）` : "")
        : "（后台运行，无网页）";
      reply = `用户已确认安装市场应用「${spec.appName}」（应用 id：${result.app.id}，来自 ${spec.sourceName} v${spec.version}${secretNote}），当前运行中${addrPart}。`;
    } else {
      reply = `用户已确认安装市场应用「${spec.appName}」（应用 id：${result.app.id}，来自 ${spec.sourceName} v${spec.version}${secretNote}），当前为已停止状态（未立即启动）；需要启动时可用 start_app。`;
    }

    const pub = await finishCardAndDeliver(runtime, answered, spec.jobId, redact(reply));
    return { status: 200, body: { card: pub } };
  } finally {
    release();
  }
}

// ============================================================================
// 工具 2：show_app_env
// ============================================================================

export function showAppEnvTool(runtime: HobRuntime, assistantId: string): ToolDefinition<any, any> {
  return {
    name: "show_app_env",
    label: "查看应用环境变量",
    description: "只读查看指定应用的 app.json 声明配置和自定义环境变量。非敏感项返回当前值，敏感项只返回「已设置 / 未设置」，不返回任何明文密钥。",
    parameters: Type.Object({
      app: Type.String({ description: "应用 id" }),
    }),
    execute: async (_callId: string, params: any) => {
      try {
        const rec = ownedApp(runtime, assistantId, params?.app);
        const view = runtime.apps.configView(rec);
        const lines: string[] = [`应用「${rec.name}」（${rec.id}）· 状态：${STATUS_TEXT[rec.status]}`];
        if (view.schemaError) {
          lines.push(`app.json 配置解析有误：${view.schemaError}`);
        }
        if (view.missing.length) {
          lines.push(`缺少必填配置：${view.missing.join("、")}`);
        }
        if (!view.fields.length && !view.customEnv.length) {
          lines.push("没有声明配置，也没有自定义环境变量。");
          return ok(lines.join("\n"));
        }

        if (view.fields.length) {
          lines.push("", "应用配置（app.json）：");
          for (const field of view.fields) {
            const title = field.title?.trim() || field.key;
            const typeLabel = `${field.type}${field.multiple ? "[]" : ""}`;
            const reqLabel = field.required ? "必填" : "可选";
            const secLabel = field.sensitive ? "敏感" : "普通";
            let valText: string;
            if (field.sensitive) {
              valText = field.configured ? "已设置" : "未设置";
            } else if (field.value !== undefined) {
              valText = formatConfigEnvValue(field.value) ?? "";
            } else if (field.default !== undefined) {
              valText = `未设置（默认：${formatConfigEnvValue(field.default) ?? ""}）`;
            } else {
              valText = "未设置";
            }
            lines.push(`- ${title}（${field.key}）· ${typeLabel} · ${reqLabel} · ${secLabel}：${valText}`);
          }
        }

        if (view.customEnv.length) {
          lines.push("", "自定义环境变量：");
          for (const item of view.customEnv) {
            const secLabel = item.sensitive ? "敏感" : "普通";
            const valText = item.sensitive ? (item.configured ? "已设置" : "未设置") : (item.value ?? "");
            const conflict = item.conflictWithConfig ? "（与上方应用配置同名，已失效，建议删除）" : "";
            lines.push(`- ${item.key} · ${secLabel}：${valText}${conflict}`);
          }
        }

        return ok(lines.join("\n"));
      } catch (error) {
        return fail(errorText(error));
      }
    },
  } as unknown as ToolDefinition<any, any>;
}

// ============================================================================
// 工具 3：update_app_env
// ============================================================================

export function updateAppEnvTool(runtime: HobRuntime, assistantId: string): ToolDefinition<any, any> {
  return {
    name: "update_app_env",
    label: "修改应用环境变量",
    description: "增量修改应用的非敏感 app.json 声明配置或非敏感自定义环境变量（保留未提及项及所有敏感项）。严禁用于写入、清空或删除任何敏感项；涉及密钥、令牌、口令等敏感项时必须调用 request_app_secrets。运行中的应用默认保存后重启，未运行的应用只保存不自动启动。",
    parameters: Type.Object({
      app: Type.String({ description: "应用 id" }),
      config: Type.Optional(Type.Record(Type.String(), Type.Unknown(), {
        description: "增量修改 app.json 非敏感声明配置：键名 -> 新值，传 null 表示清空；省略的键保持不变。禁止传入任何 sensitive 为 true 的敏感项。",
      })),
      setEnv: Type.Optional(Type.Record(Type.String(), Type.String(), {
        description: "新增或修改非敏感自定义环境变量（键值均为字符串）。禁止覆盖已存在的敏感自定义环境变量，也不支持设置系统保留/禁止变量。",
      })),
      unsetEnv: Type.Optional(Type.Array(Type.String(), {
        description: "要删除的非敏感自定义环境变量名列表（不能用于删除敏感环境变量）。",
      })),
      restart: Type.Optional(Type.Boolean({
        description: "应用正在运行时，保存后是否自动重启（默认 true）。未运行时不会自动启动。",
      })),
    }),
    execute: async (_callId: string, params: any) => {
      try {
        const rec = ownedApp(runtime, assistantId, params?.app);
        const hasConfig = isPlainObject(params?.config) && Object.keys(params.config).length > 0;
        const hasSetEnv = isPlainObject(params?.setEnv) && Object.keys(params.setEnv).length > 0;
        const hasUnsetEnv = Array.isArray(params?.unsetEnv) && params.unsetEnv.length > 0;
        if (!hasConfig && !hasSetEnv && !hasUnsetEnv) {
          return fail("请至少提供 config、setEnv 或 unsetEnv 中的一项修改内容。");
        }
        if (params?.config !== undefined && !isPlainObject(params.config)) return fail("config 必须是对象。");
        if (params?.setEnv !== undefined && !isPlainObject(params.setEnv)) return fail("setEnv 必须是字符串键值对象。");
        if (params?.unsetEnv !== undefined && !Array.isArray(params.unsetEnv)) return fail("unsetEnv 必须是字符串数组。");

        const { schema, schemaError } = loadAppConfigSchema(manifestDir(runtime.home, rec));
        const secrets = readSecrets(runtime.home);
        const changedKeys: string[] = [];

        // 1. config 校验（硬拒敏感项）
        let configPatch: Record<string, AppConfigValue | null> | undefined;
        if (hasConfig) {
          if (schemaError) {
            return fail(`app.json 配置解析有误，无法修改声明配置：${schemaError}`);
          }
          configPatch = {};
          for (const [key, rawVal] of Object.entries(params.config as Record<string, unknown>)) {
            assertAllowedAppEnvKey(key);
            if (!Object.hasOwn(schema, key)) {
              return fail(`未声明的配置项：${key}。可用 show_app_env 查看已声明的键名，或用 setEnv 添加自定义环境变量。`);
            }
            const field = schema[key]!;
            if (field.sensitive) {
              return fail(`配置项 ${key} 是敏感项，不能通过 update_app_env 修改或清空。请调用 request_app_secrets 让用户在安全配置卡中操作。`);
            }
            if (rawVal === null || rawVal === undefined) {
              configPatch[key] = null;
            } else {
              configPatch[key] = rawVal as AppConfigValue;
            }
            changedKeys.push(key);
          }
        }

        // 2. setEnv / unsetEnv 校验（硬拒覆盖/删除已保存敏感自定义变量）
        let customEnvTarget: AppCustomEnvInput[] | undefined;
        if (hasSetEnv || hasUnsetEnv) {
          const schemaKeysUpper = new Set(Object.keys(schema).map((k) => k.toUpperCase()));
          const customPrefix = `app:${rec.id}:env:`;
          const existingSecretKeys = new Map<string, string>(); // upper -> exactKey
          for (const sKey of Object.keys(secrets)) {
            if (!sKey.startsWith(customPrefix)) continue;
            const k = sKey.slice(customPrefix.length);
            if (k) existingSecretKeys.set(k.toUpperCase(), k);
          }

          const setEntries = new Map<string, { key: string; value: string }>(); // upper -> entry
          if (hasSetEnv) {
            for (const [rawKey, rawVal] of Object.entries(params.setEnv as Record<string, unknown>)) {
              const key = rawKey.trim();
              assertAllowedAppEnvKey(key);
              if (typeof rawVal !== "string") {
                return fail(`环境变量 ${key} 的值必须是字符串。`);
              }
              const upper = key.toUpperCase();
              if (existingSecretKeys.has(upper)) {
                return fail(`环境变量 ${key} 是已保存的敏感变量，不能通过 update_app_env 修改或删除。请调用 request_app_secrets 让用户在安全配置卡中操作。`);
              }
              if (schemaKeysUpper.has(upper)) {
                return fail(`自定义环境变量 ${key} 与应用声明的配置项同名，请在 config 中修改。`);
              }
              const dup = setEntries.get(upper);
              if (dup) {
                return fail(`setEnv 中存在重复键（不区分大小写）：${dup.key} 与 ${key}。`);
              }
              setEntries.set(upper, { key, value: rawVal });
              changedKeys.push(key);
            }
          }

          const unsetUppers = new Set<string>();
          if (hasUnsetEnv) {
            for (const rawKey of params.unsetEnv as unknown[]) {
              if (typeof rawKey !== "string" || !rawKey.trim()) {
                return fail("unsetEnv 中的变量名必须是非空字符串。");
              }
              const key = rawKey.trim();
              assertAllowedAppEnvKey(key);
              const upper = key.toUpperCase();
              if (existingSecretKeys.has(upper)) {
                return fail(`环境变量 ${key} 是已保存的敏感变量，不能通过 update_app_env 修改或删除。请调用 request_app_secrets 让用户在安全配置卡中操作。`);
              }
              if (setEntries.has(upper)) {
                return fail(`不能在同一次调用中同时设置和删除环境变量 ${key}。`);
              }
              unsetUppers.add(upper);
              changedKeys.push(`-${key}`);
            }
          }

          // 合并构造全量 customEnv：保留所有现有敏感自定义项（不传 value 保持密文原样）
          const merged = new Map<string, AppCustomEnvInput>();
          for (const [upper, exactKey] of existingSecretKeys) {
            merged.set(upper, { key: exactKey, sensitive: true });
          }
          for (const [k, v] of Object.entries(rec.env ?? {})) {
            const upper = k.toUpperCase();
            if (existingSecretKeys.has(upper)) continue;
            if (unsetUppers.has(upper)) continue;
            if (schemaKeysUpper.has(upper)) continue; // 顺手剔除已失效的历史冲突项（或只在 unset 时删？保留未删的若仍冲突会导致 computeAppConfigUpdate 报错！）
            merged.set(upper, { key: k, sensitive: false, value: v });
          }
          for (const [upper, entry] of setEntries) {
            merged.set(upper, { key: entry.key, sensitive: false, value: entry.value });
          }
          customEnvTarget = [...merged.values()];
        }

        const wasRunning = rec.running;
        const restart = typeof params?.restart === "boolean" ? params.restart : true;
        // 未运行时允许先改非敏感配置（可能还缺其他敏感必填项待用 request_app_secrets 补齐）；运行中仍严格要求不缺必填
        const res = await runtime.apps.saveConfig(
          rec,
          {
            ...(configPatch ? { config: configPatch } : {}),
            ...(customEnvTarget ? { customEnv: customEnvTarget } : {}),
            restart,
          },
          { allowMissingRequired: !wasRunning },
        );

        const changedDesc = [...new Set(changedKeys)].join("、");
        if (wasRunning) {
          if (res.restartError) {
            return ok(`已更新「${rec.name}」（${rec.id}）的非敏感环境变量（修改：${changedDesc}），但重启失败（已保留新配置）：${res.restartError}。可用 show_app 查看日志排查。`);
          }
          if (res.restarted) {
            return ok(`已更新「${rec.name}」（${rec.id}）的非敏感环境变量（修改：${changedDesc}），应用已重启并正常运行。`);
          }
          return ok(`已更新「${rec.name}」（${rec.id}）的非敏感环境变量（修改：${changedDesc}）；本次未重启，下次重启后生效。`);
        }

        const stillMissing = res.config.missing;
        const missingHint = stillMissing.length
          ? `当前仍缺少必填配置项（${stillMissing.join("、")}），敏感项请调用 request_app_secrets 请用户填写。`
          : "需要启动时请用 start_app。";
        return ok(`已更新「${rec.name}」（${rec.id}）的非敏感环境变量（修改：${changedDesc}）。应用当前为${STATUS_TEXT[rec.status]}状态，未自动启动；${missingHint}`);
      } catch (error) {
        return fail(errorText(error));
      }
    },
  } as unknown as ToolDefinition<any, any>;
}

// ============================================================================
// 工具 4：request_app_secrets
// ============================================================================

export function requestAppSecretsTool(
  runtime: HobRuntime,
  assistantId: string,
  place: Place | undefined,
  jobId?: string,
): ToolDefinition<any, any> {
  return {
    name: "request_app_secrets",
    label: "请求填写应用敏感配置",
    description: "在对话中发起应用敏感环境变量安全填写卡，让用户直接把密钥、令牌、密码等敏感项填好加密保存在本机，助手看不到明文。也可同时带上缺失的非敏感必填项一次性补齐。不要传任何值，也不要让用户在聊天中发密钥。",
    parameters: Type.Object({
      app: Type.String({ description: "应用 id" }),
      fields: Type.Optional(Type.Array(Type.String(), {
        description: "要填写或修改的 app.json 声明配置键名（可含敏感项，也可一并带上缺失的非敏感必填项一起补齐）。不填且 customEnv 也为空时，自动选中所有缺失必填项。",
      })),
      customEnv: Type.Optional(Type.Array(Type.Object({
        key: Type.String({ description: "自定义敏感环境变量名" }),
        title: Type.Optional(Type.String({ description: "展示给用户的名称（如「Webhook 密钥」）" })),
        description: Type.Optional(Type.String({ description: "一句话说明用途或获取方式" })),
        required: Type.Optional(Type.Boolean({ description: "新增时是否必填，默认 true" })),
      }), { description: "要填写、更新或删除的敏感自定义环境变量清单（只填变量名和说明，不要传值）" })),
      reason: Type.String({ description: "一句话告诉用户为什么需要配置这些项" }),
      startAfterSave: Type.Optional(Type.Boolean({ description: "仅当应用当前未运行时生效：是否默认勾选「保存后启动应用」" })),
    }),
    execute: async (_callId: string, params: any, signal?: AbortSignal) => {
      try {
        const rec = ownedApp(runtime, assistantId, params?.app);
        const reason = typeof params?.reason === "string" ? params.reason.trim() : "";
        if (!reason) return fail("请提供 reason，用一句话告诉用户为什么需要配置这些项。");

        // 检查当前会话是否已有同应用的未完成 appEnv 卡
        const openDup = runtime.store.cards().find(
          (c) =>
            c.status === "open" &&
            c.appEnv &&
            c.appEnv.appId === rec.id &&
            samePlace(placeOf(c), place),
        );
        if (openDup) {
          return fail(`当前对话已经有一张等待填写的「${rec.name}」环境变量卡片，请等待用户填写或取消后再重新发起。`);
        }

        const view = runtime.apps.configView(rec);
        const { schema, schemaError } = loadAppConfigSchema(manifestDir(runtime.home, rec));
        const secrets = readSecrets(runtime.home);

        const reqFieldKeys: string[] = Array.isArray(params?.fields)
          ? params.fields.map((k: unknown) => (typeof k === "string" ? k.trim() : "")).filter(Boolean)
          : [];
        const reqCustom: Array<{ key: string; title?: string; description?: string; required?: boolean }> =
          Array.isArray(params?.customEnv) ? params.customEnv : [];

        let declaredKeys = [...new Set(reqFieldKeys)];
        if (!declaredKeys.length && !reqCustom.length) {
          if (schemaError) {
            return fail(`app.json 配置解析有误：${schemaError}`);
          }
          if (!view.missing.length) {
            return fail("该应用当前没有缺失的必填配置项，请通过 fields 或 customEnv 指定要配置的敏感变量名。");
          }
          declaredKeys = [...view.missing];
        }

        if (declaredKeys.length > 0 && schemaError) {
          return fail(`app.json 配置解析有误，无法按声明配置出卡：${schemaError}`);
        }

        const cardFields: AppEnvCardField[] = [];
        const declaredUpper = new Set<string>();

        for (const key of declaredKeys) {
          assertAllowedAppEnvKey(key);
          if (!Object.hasOwn(schema, key)) {
            return fail(`未声明的配置项：${key}。可用 show_app_env 查看 app.json 中的键名，自定义敏感项请放到 customEnv。`);
          }
          const rawField = schema[key]!;
          const pubField = publicFieldView(rawField);
          const sKey = appConfigSecretKey(rec.id, key);
          const configured = rawField.sensitive
            ? secrets[sKey] !== undefined
            : Boolean(rec.config && Object.hasOwn(rec.config, key));
          const currentValue = !rawField.sensitive && rec.config && Object.hasOwn(rec.config, key)
            ? rec.config[key]
            : undefined;
          declaredUpper.add(key.toUpperCase());
          cardFields.push({
            kind: "declared",
            key,
            title: pubField.title?.trim() || key,
            ...(pubField.description ? { description: pubField.description } : {}),
            field: pubField,
            configured,
            ...(currentValue !== undefined ? { currentValue } : {}),
          });
        }

        const schemaKeysUpper = new Set(Object.keys(schema).map((k) => k.toUpperCase()));
        const customSeenUpper = new Set<string>();
        const plainEnvUpper = new Set(Object.keys(rec.env ?? {}).map((k) => k.toUpperCase()));

        for (const item of reqCustom) {
          if (!isPlainObject(item) || typeof item.key !== "string" || !item.key.trim()) {
            return fail("customEnv 的每一项必须包含非空字符串 key。");
          }
          const key = item.key.trim();
          assertAllowedAppEnvKey(key);
          const upper = key.toUpperCase();
          if (schemaKeysUpper.has(upper) || declaredUpper.has(upper)) {
            return fail(`自定义敏感环境变量 ${key} 与 app.json 声明的配置项同名，请放入 fields 中。`);
          }
          if (customSeenUpper.has(upper)) {
            return fail(`customEnv 中存在重复键（不区分大小写）：${key}。`);
          }
          customSeenUpper.add(upper);

          const sKey = appCustomEnvSecretKey(rec.id, key);
          const hasSecret = secrets[sKey] !== undefined;
          const upgradingFromPlain = !hasSecret && plainEnvUpper.has(upper);
          const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : key;
          const description = typeof item.description === "string" && item.description.trim() ? item.description.trim() : undefined;
          const required = typeof item.required === "boolean" ? item.required : !hasSecret;

          cardFields.push({
            kind: "custom",
            key,
            title,
            ...(description ? { description } : {}),
            field: {
              type: "string",
              title,
              ...(description ? { description } : {}),
              required,
              sensitive: true,
            },
            configured: hasSecret,
            ...(upgradingFromPlain ? { upgradingFromPlain: true } : {}),
          });
        }

        // 防滥发卡门禁：至少包含 1 个敏感项
        const hasAnySecret = cardFields.some((f) => f.kind === "custom" || f.field.sensitive === true);
        if (!hasAnySecret) {
          return fail("所选配置项均非敏感项，请直接用 update_app_env 修改，无需发安全配置卡。");
        }

        const assistant = runtime.store.assistant(rec.assistantId);
        const coversAllMissing = view.missing.length > 0 && view.missing.every((k) => cardFields.some((f) => f.kind === "declared" && f.key === k));
        const defaultStartAfterSave = rec.running
          ? false
          : (typeof params?.startAfterSave === "boolean" ? params.startAfterSave : coversAllMissing);

        const spec: AppEnvCardSpec = {
          appId: rec.id,
          appName: rec.name,
          assistantId: rec.assistantId,
          assistantName: assistant?.name ?? rec.assistantId,
          reason,
          wasRunning: rec.running,
          defaultStartAfterSave,
          fields: cardFields,
          ...(jobId ? { jobId } : {}),
        };

        const record: CardRecord = {
          id: newId("c-"),
          owner: { type: "assistant", assistantId },
          appEnv: spec,
          ...placeFields(place),
          card: buildEnvSummaryCard(spec),
          status: "open",
          createdAt: new Date().toISOString(),
        };

        await runtime.router.addCard(assistantId, record, place);

        if (jobId) {
          const reply = await runtime.jobs.waitForCard(jobId, record.id, signal);
          return ok(reply, { cardId: record.id });
        }
        return endTurn(`已向用户发出「${rec.name}」（${rec.id}）的环境变量安全填写卡，这一轮先到这里；用户保存或取消后，结果会回到对话。`);
      } catch (error) {
        return fail(errorText(error));
      }
    },
  } as unknown as ToolDefinition<any, any>;
}

// ============================================================================
// 卡片提交处理 2：answerAppEnvCard
// ============================================================================

export async function answerAppEnvCard(
  runtime: HobRuntime,
  record: CardRecord,
  input: CardActionRequest,
): Promise<AppCardActionResult> {
  const spec = record.appEnv!;
  const release = acquireInFlight(runtime, record.id, spec.jobId);
  if (!release) {
    return { status: 409, body: { error: t("正在处理中，请稍候"), card: publicCardRecord(record) } };
  }

  try {
    const action = isPlainObject(input.action) ? input.action : {};
    const kind = typeof action.kind === "string" ? action.kind : "";

    // 取消分支
    if (kind === "cancel") {
      const buttonText = input.button_text || (typeof action.text === "string" ? action.text : undefined) || t("取消");
      return await finishAppCardOutcome(runtime, record, "cancelled", {
        jobId: spec.jobId,
        action,
        buttonText,
        modelReply: `用户取消了配置应用「${spec.appName}」（${spec.appId}）的环境变量。`,
      });
    }

    if (kind !== "save") {
      return { status: 400, body: { error: "无效的配置卡片操作" } };
    }

    // 任务存活检查
    if (spec.jobId && runtime.jobs.isStoppingOrEnded(spec.jobId)) {
      const reason = t("关联任务已结束，本次配置已失效");
      const expired = expireAppCard(runtime, record.id, reason);
      return { status: 409, body: { error: reason, card: expired ?? publicCardRecord(record) } };
    }

    // 目标应用存在检查
    const rec = runtime.apps.get(spec.appId);
    if (!rec) {
      return await finishAppCardOutcome(runtime, record, "expired", {
        jobId: spec.jobId,
        uiReason: t("应用已不存在"),
        modelReply: `应用「${spec.appName}」（${spec.appId}）已不存在，本次环境变量配置卡片已作废。`,
      });
    }

    // 解析 form_value（只接受卡片白名单字段，防止越界注入）
    const form = isPlainObject(input.form_value) ? input.form_value : {};
    const rawValues = isPlainObject(form.values) ? form.values : {};
    const clearedList = Array.isArray(form.cleared)
      ? form.cleared.filter((k): k is string => typeof k === "string")
      : [];
    const clearedSet = new Set(clearedList);
    const allowedKeys = new Set(spec.fields.map((f) => f.key));

    for (const k of [...Object.keys(rawValues), ...clearedSet]) {
      if (!allowedKeys.has(k)) {
        return { status: 400, body: { error: t("未在卡片中声明的配置项：{key}", { key: k }) } };
      }
    }

    const liveRunning = rec.running;
    const startAfterSave = !liveRunning && form.startAfterSave === true;

    const { schema } = loadAppConfigSchema(manifestDir(runtime.home, rec));
    const secrets = readSecrets(runtime.home);
    const fieldErrors: Record<string, string> = {};
    const submittedSecrets: string[] = [];
    const configPatch: Record<string, AppConfigValue | null> = {};
    let hasDeclaredMutation = false;
    let hasCustomMutation = false;
    const frozenFields: AppEnvFrozenField[] = [];

    // 先准备现有自定义 env 映射，再合并卡片里的 custom 项
    const customPrefix = `app:${rec.id}:env:`;
    const schemaKeysUpper = new Set(Object.keys(schema).map((k) => k.toUpperCase()));
    const existingCustomMap = new Map<string, AppCustomEnvInput>(); // upper -> input
    for (const sKey of Object.keys(secrets)) {
      if (!sKey.startsWith(customPrefix)) continue;
      const k = sKey.slice(customPrefix.length);
      if (k && !schemaKeysUpper.has(k.toUpperCase())) {
        existingCustomMap.set(k.toUpperCase(), { key: k, sensitive: true });
      }
    }
    for (const [k, v] of Object.entries(rec.env ?? {})) {
      const upper = k.toUpperCase();
      if (existingCustomMap.has(upper) || schemaKeysUpper.has(upper)) continue;
      existingCustomMap.set(upper, { key: k, sensitive: false, value: v });
    }

    for (const item of spec.fields) {
      const key = item.key;
      const isCleared = clearedSet.has(key);
      const rawVal = Object.hasOwn(rawValues, key) ? rawValues[key] : undefined;

      if (item.kind === "declared") {
        const liveField = schema[key] ? publicFieldView(schema[key]!) : item.field;
        const isSensitive = Boolean(liveField.sensitive);
        if (isSensitive) {
          const liveConfigured = secrets[appConfigSecretKey(rec.id, key)] !== undefined;
          if (isCleared) {
            if (liveField.required && (liveRunning || startAfterSave)) {
              fieldErrors[key] = t("此项为必填");
              continue;
            }
            configPatch[key] = null;
            hasDeclaredMutation = true;
            frozenFields.push({ kind: "declared", key, title: item.title, sensitive: true, state: "cleared" });
          } else if (rawVal !== undefined && rawVal !== null && rawVal !== "") {
            const formatted = formatConfigEnvValue(rawVal);
            if (formatted) submittedSecrets.push(formatted);
            const checked = normalizeAndValidateFieldValue(key, liveField, rawVal, { coerceString: true, useDefault: true });
            if (!checked.ok) {
              fieldErrors[key] = checked.error;
              continue;
            }
            if (checked.value !== undefined) {
              configPatch[key] = checked.value;
              hasDeclaredMutation = true;
              frozenFields.push({ kind: "declared", key, title: item.title, sensitive: true, state: "saved" });
            }
          } else if (liveConfigured) {
            frozenFields.push({ kind: "declared", key, title: item.title, sensitive: true, state: "kept" });
          } else if (liveField.required) {
            fieldErrors[key] = t("此项为必填");
          } else {
            frozenFields.push({ kind: "declared", key, title: item.title, sensitive: true, state: "unchanged_empty" });
          }
        } else {
          // 声明非敏感项（随缺项一并带入）
          if (isCleared) {
            if (liveField.required && (liveRunning || startAfterSave)) {
              fieldErrors[key] = t("此项为必填");
              continue;
            }
            configPatch[key] = null;
            hasDeclaredMutation = true;
            frozenFields.push({ kind: "declared", key, title: item.title, sensitive: false, state: "cleared" });
          } else {
            const effectiveRaw = rawVal !== undefined ? rawVal : item.currentValue;
            const checked = normalizeAndValidateFieldValue(key, liveField, effectiveRaw, { coerceString: true, useDefault: true });
            if (!checked.ok) {
              fieldErrors[key] = checked.error;
              continue;
            }
            if (checked.value !== undefined) {
              configPatch[key] = checked.value;
              hasDeclaredMutation = true;
              frozenFields.push({
                kind: "declared",
                key,
                title: item.title,
                sensitive: false,
                state: "saved",
                displayValue: formatConfigEnvValue(checked.value),
              });
            } else {
              frozenFields.push({ kind: "declared", key, title: item.title, sensitive: false, state: "unchanged_empty" });
            }
          }
        }
      } else {
        // custom 敏感项
        const upper = key.toUpperCase();
        const liveSecretExists = secrets[appCustomEnvSecretKey(rec.id, key)] !== undefined;
        hasCustomMutation = true;
        if (isCleared) {
          existingCustomMap.delete(upper);
          frozenFields.push({ kind: "custom", key, title: item.title, sensitive: true, state: "cleared" });
        } else if (typeof rawVal === "string" && rawVal !== "") {
          if (rawVal.includes("\0")) {
            fieldErrors[key] = t("不能包含空字符");
            continue;
          }
          if (byteLength(rawVal) > MAX_ENV_VALUE_BYTES) {
            fieldErrors[key] = t("不能超过 64 KB");
            continue;
          }
          submittedSecrets.push(rawVal);
          existingCustomMap.set(upper, { key, sensitive: true, value: rawVal });
          frozenFields.push({ kind: "custom", key, title: item.title, sensitive: true, state: "saved" });
        } else if (liveSecretExists) {
          existingCustomMap.set(upper, { key, sensitive: true });
          frozenFields.push({ kind: "custom", key, title: item.title, sensitive: true, state: "kept" });
        } else if (item.field.required) {
          fieldErrors[key] = t("此项为必填");
        } else {
          frozenFields.push({ kind: "custom", key, title: item.title, sensitive: true, state: "unchanged_empty" });
        }
      }
    }

    if (Object.keys(fieldErrors).length > 0) {
      const next: CardRecord = {
        ...record,
        version: nextCardVersion(record),
        feedback: { errors: fieldErrors },
        updatedAt: new Date().toISOString(),
      };
      runtime.store.saveCard(next);
      const pub = publicCardRecord(next);
      runtime.bus.emit({ type: "card", card: pub });
      return { status: 200, body: { card: pub } };
    }

    // 置 processing: true 推卡
    const processingRecord: CardRecord = {
      ...record,
      version: nextCardVersion(record),
      processing: true,
      feedback: undefined,
      updatedAt: new Date().toISOString(),
    };
    runtime.store.saveCard(processingRecord);
    runtime.bus.emit({ type: "card", card: publicCardRecord(processingRecord) });

    const secretFragments = collectSecretFragments(submittedSecrets);
    const redact = (text: string) => redactSecrets(text, secretFragments);

    let saveRes;
    try {
      saveRes = await runtime.apps.saveConfig(
        rec,
        {
          ...(hasDeclaredMutation ? { config: configPatch } : {}),
          ...(hasCustomMutation ? { customEnv: [...existingCustomMap.values()] } : {}),
          restart: liveRunning,
        },
        { allowMissingRequired: !liveRunning },
      );
    } catch (error) {
      const safeErr = redact(errorText(error));
      const latest = runtime.store.card(record.id) ?? processingRecord;
      const retryCard: CardRecord = {
        ...latest,
        version: nextCardVersion(latest),
        processing: undefined,
        feedback: { toast: { type: "error", content: safeErr } },
        updatedAt: new Date().toISOString(),
      };
      runtime.store.saveCard(retryCard);
      const pub = publicCardRecord(retryCard);
      runtime.bus.emit({ type: "card", card: pub });
      return { status: 200, body: { card: pub } };
    }

    let started = false;
    let restartError = saveRes.restartError ? redact(saveRes.restartError) : undefined;

    if (!liveRunning && startAfterSave) {
      try {
        const child = await runtime.apps.run(rec);
        const check = await verifyStarted(runtime, rec, child);
        if (!check.ok) {
          runtime.apps.stop(rec);
          rec.status = "failed";
          rec.since = new Date().toISOString();
          runtime.apps.save(rec);
          restartError = redact(check.error);
        } else {
          started = true;
        }
      } catch (error) {
        if (error instanceof AppMissingConfigError) {
          restartError = redact(error.message);
        } else {
          restartError = redact(errorText(error));
        }
      }
    }

    const latestRec = runtime.apps.get(rec.id) ?? rec;
    const summaryText = liveRunning
      ? (restartError ? t("配置已保存，但重启未成功") : t("配置已保存并重启"))
      : startAfterSave
        ? (restartError ? t("配置已保存，但启动未成功") : t("配置已保存并启动"))
        : t("配置已保存");

    const buttonText = input.button_text || (typeof action.text === "string" ? action.text : undefined) || t("保存");
    const latestCard = runtime.store.card(record.id) ?? processingRecord;
    const cleanLatest = { ...latestCard };
    delete cleanLatest.processing;
    delete cleanLatest.feedback;

    const answered: CardRecord = {
      ...cleanLatest,
      version: nextCardVersion(latestCard),
      status: "done",
      result: { action, buttonText },
      appEnv: {
        ...spec,
        outcome: "saved",
        restarted: saveRes.restarted,
        started,
        resultSummary: summaryText,
        ...(restartError ? { restartError } : {}),
        frozenFields,
      },
      updatedAt: new Date().toISOString(),
    };

    const stateLabel = (s: AppEnvFrozenField["state"]) =>
      s === "saved" ? "已保存" : s === "kept" ? "保持不变" : s === "cleared" ? "已清空" : "未填写";
    const fieldSummary = frozenFields.map((f) => `${f.key}（${stateLabel(f.state)}）`).join("、");
    const summaryObj = runtime.apps.summary(latestRec);
    const addrPart = summaryObj.web && summaryObj.url ? `，地址 ${summaryObj.url}` : "";
    let reply = `用户已完成应用「${latestRec.name}」（${latestRec.id}）的环境变量配置：${fieldSummary}。`;
    if (liveRunning) {
      reply += restartError
        ? `配置已保存，但重启未成功：${restartError}。`
        : `应用已重启，当前状态：${STATUS_TEXT[latestRec.status]}${addrPart}。`;
    } else if (startAfterSave) {
      reply += restartError
        ? `配置已保存，但启动未成功：${restartError}。`
        : `应用已启动，当前状态：${STATUS_TEXT[latestRec.status]}${addrPart}。`;
    } else {
      reply += `应用当前状态：${STATUS_TEXT[latestRec.status]}（未启动）。`;
    }

    const pub = await finishCardAndDeliver(runtime, answered, spec.jobId, redact(reply));
    return { status: 200, body: { card: pub } };
  } finally {
    release();
  }
}
