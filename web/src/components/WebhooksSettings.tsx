// 设置 → Webhook：按助手筛选与分组折叠展示入站 Webhook，支持单条与助手级总并发上限双保险配置、
// 新建、改、停用、换密钥、删、试跑，以及最近的投递记录。
// 密钥以 AES-256-GCM 密文保存在本机 webhooks.json 中，界面只在新建、更换密钥或切换鉴权方式时展示一次。
import { useEffect, useId, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { AssistantSummary } from "../../../shared/types.ts";
import {
  DEFAULT_ASSISTANT_MAX_PENDING_RUNS,
  DEFAULT_MAX_PENDING_RUNS,
  MAX_PENDING_RUNS_LIMIT,
  WEBHOOK_EVENT_TYPES_MAX,
} from "../../../shared/webhooks.ts";
import type {
  WebhookAttempt,
  WebhookCredential,
  WebhookInput,
  WebhookView,
  WebhooksView,
} from "../../../shared/webhooks.ts";
import { copyText } from "../clipboard.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import {
  createWebhook,
  deleteWebhook,
  loadWebhooks,
  patchWebhook,
  patchWebhookAssistantLimit,
  rotateWebhookSecret,
  setNotice,
  testWebhook,
  useApp,
} from "../store.ts";
import {
  ALL_ASSISTANTS_FILTER,
  DELETED_ASSISTANT_GROUP_ID,
  buildAssistantWebhookGroups,
  filterAttemptsByAssistant,
  normalizeAssistantFilter,
  parsePendingRunsLimit,
  type AssistantWebhookGroup,
} from "../webhooks-view.ts";
import { Select } from "./Select.tsx";
import { Group, PageHead, Seg } from "./SettingsParts.tsx";
import { DelayedSkeleton } from "./Skeleton.tsx";

const OUTCOME_LABEL: Record<WebhookAttempt["outcome"], () => string> = {
  accepted: () => t("已收下"),
  duplicate: () => t("重复，已忽略"),
  ignored: () => t("按过滤跳过"),
  rejected: () => t("拒绝"),
};

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function timeText(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  return `${at.getMonth() + 1}/${at.getDate()} ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

function copyWithNotice(value: string): void {
  void copyText(value).then((ok) => setNotice(ok ? t("已复制") : t("复制失败：浏览器不允许写入剪贴板")));
}

/** 一次性的密钥展示：地址、密钥、curl 示例，都能复制。关掉就不再显示密钥。 */
function CredentialPanel({ credential, onClose }: { credential: WebhookCredential; onClose: () => void }) {
  const isHmac = credential.webhook.auth === "hmac";
  const blocks: { label: string; value: string }[] = [
    { label: t("入站地址"), value: credential.url },
    { label: isHmac ? t("签名密钥（HMAC，只显示这一次）") : t("密钥（只显示这一次）"), value: credential.secret },
    { label: t("curl 示例"), value: credential.curl },
  ];
  return (
    <Group>
      <div className="group-card wh-cred-card">
        <div className="wh-cred-head">
          <div>
            <div className="wh-cred-title">{t("一次性凭据")}</div>
            <div className="wh-cred-sub">{t("把下面这些填进发送方（手机脚本、GitHub、路由器……），右侧点一下即可复制")}</div>
          </div>
          <button type="button" className="hob-btn hob-btn-sm" onClick={onClose}>{t("收起了")}</button>
        </div>
        {blocks.map((block) => (
          <div className="wh-code-block" key={block.label}>
            <div className="wh-code-head">
              <span>{block.label}</span>
              <button
                type="button"
                className="hob-icon-btn"
                title={t("复制")}
                aria-label={t("复制")}
                onClick={() => copyWithNotice(block.value)}
              >
                <Icon name="copy" size={14} />
              </button>
            </div>
            <pre className="wh-code-pre">{block.value}</pre>
          </div>
        ))}
        <div className="note" style={{ margin: 0 }}>
          {t("密钥已通过本机 AES-256-GCM 加密保存在 webhooks.json 中，磁盘不落明文，界面仅在新建、更换密钥或切换鉴权方式时展示这一次。别把它写进聊天记录、文件或截图。")}
        </div>
      </div>
    </Group>
  );
}

/** 新建 / 编辑的表单。两件事共用一套字段，提交时按调用的接口走。 */
function TriggerForm({
  assistants,
  editing,
  defaultAssistantId,
  inline,
  onDone,
  onCancel,
}: {
  assistants: AssistantSummary[];
  editing?: WebhookView;
  defaultAssistantId?: string;
  inline?: boolean;
  onDone: (result: { webhook: WebhookView; credential?: WebhookCredential }) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(editing?.name ?? "");
  const [assistantId, setAssistantId] = useState(
    editing?.assistantId ?? defaultAssistantId ?? assistants[0]?.id ?? "",
  );
  const [instruction, setInstruction] = useState(editing?.instruction ?? "");
  const [delivery, setDelivery] = useState<"job" | "message">(editing?.delivery ?? "job");
  const [auth, setAuth] = useState<"bearer" | "hmac">(editing?.auth ?? "bearer");
  const [eventTypes, setEventTypes] = useState((editing?.eventTypes ?? []).join(", "));
  const [filterText, setFilterText] = useState(
    Object.entries(editing?.payloadFilter ?? {}).map(([field, value]) => `${field}=${value}`).join("\n"),
  );
  const [maxPending, setMaxPending] = useState(String(editing?.maxPendingRuns ?? DEFAULT_MAX_PENDING_RUNS));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fieldIds = useId();
  const parsedMaxPending = parsePendingRunsLimit(maxPending);

  const parseFilter = (): Record<string, string> | null => {
    const out: Record<string, string> = {};
    for (const line of filterText.split("\n")) {
      const text = line.trim();
      if (!text) continue;
      const at = text.indexOf("=");
      if (at <= 0) throw new Error(t("正文过滤每行写成 字段=值，比如 status=done"));
      out[text.slice(0, at).trim()] = text.slice(at + 1).trim();
    }
    return Object.keys(out).length ? out : null;
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const maxPendingRuns = parsePendingRunsLimit(maxPending);
      if (maxPendingRuns === null) {
        throw new Error(t("未完成任务数上限请填写 1–{max} 的整数", { max: MAX_PENDING_RUNS_LIMIT }));
      }
      const types = eventTypes.split(",").map((item) => item.trim()).filter(Boolean).slice(0, WEBHOOK_EVENT_TYPES_MAX);
      const body: WebhookInput = {
        name: name.trim(),
        assistantId,
        instruction: instruction.trim(),
        delivery,
        // 从「投消息」切回「起任务」时清除旧的群或话题绑定，避免服务端报 400
        ...(editing && delivery === "job" ? { groupId: null, topicId: null } : {}),
        auth,
        eventTypes: types.length ? types : null,
        payloadFilter: parseFilter(),
        maxPendingRuns,
      };
      if (!body.name) throw new Error(t("给这条 Webhook 起个名字"));
      if (!body.assistantId) throw new Error(t("选一个助手"));
      if (editing) {
        const updated = await patchWebhook(editing.id, body);
        onDone(updated);
      } else {
        const created = await createWebhook(body);
        onDone({ webhook: created.webhook, credential: created });
      }
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setBusy(false);
    }
  };

  const assistantOptions = assistants.map((assistant) => ({
    value: assistant.id,
    label: assistant.name,
  }));

  const formContent = (
    <div className={inline ? "formcard wh-form wh-form-inline" : "formcard wh-form"}>
      <div className="wh-form-title">{editing ? t("改这条 Webhook") : t("新建一条 Webhook")}</div>

      <label className="lbl" htmlFor={`${fieldIds}-name`}>{t("名字")}</label>
      <div className="field">
        <input id={`${fieldIds}-name`} value={name} disabled={busy} onChange={(e) => setName(e.target.value)} placeholder={t("例如「手机脚本结束」")} />
      </div>

      <div className="lbl">{t("交给哪个助手")}</div>
      <Select
        className="wh-select"
        value={assistantId}
        disabled={busy || !assistantOptions.length}
        onChange={setAssistantId}
        options={assistantOptions}
        aria-label={t("交给哪个助手")}
      />

      <div className="lbl" id={`${fieldIds}-delivery`}>{t("收到后的操作")}</div>
      <Seg
        items={[
          { key: "job" as const, label: t("创建后台任务") },
          { key: "message" as const, label: t("往助手的对话里投一条") },
        ]}
        value={delivery}
        ariaLabelledBy={`${fieldIds}-delivery`}
        disabled={busy}
        onChange={setDelivery}
      />

      <label className="lbl" htmlFor={`${fieldIds}-instruction`}>{t("说明（给助手看的要做的事）")}</label>
      <div className="field">
        <textarea
          id={`${fieldIds}-instruction`}
          rows={4}
          value={instruction}
          disabled={busy}
          aria-describedby={`${fieldIds}-instruction-note`}
          onChange={(e) => setInstruction(e.target.value)}
          placeholder={t("留空就让助手自己看内容判断；写清要做什么，比如「读日志判结果，然后推 Bark」")}
        />
      </div>
      <div className="note" id={`${fieldIds}-instruction-note`}>{t("收到的内容会交给这个助手处理，它能用自己的全部能力，包括执行命令。别人也能写进内容的来源（比如公开仓库的 issue），在说明里写清只做什么。")}</div>

      <div className="lbl" id={`${fieldIds}-auth`}>{t("发送方身份验证")}</div>
      <Seg
        items={[
          { key: "bearer" as const, label: t("密钥放 Authorization: Bearer") },
          { key: "hmac" as const, label: t("对正文签名（HMAC-SHA256）") },
        ]}
        value={auth}
        ariaLabelledBy={`${fieldIds}-auth`}
        disabled={busy}
        onChange={setAuth}
      />
      {editing && auth !== editing.auth ? (
        <div className="note">{t("切换鉴权方式后会自动生成新密钥，保存后请更新发送方配置。")}</div>
      ) : null}

      <label className="lbl" htmlFor={`${fieldIds}-event-types`}>{t("仅接收以下事件类型（逗号分隔，留空则全部接收）")}</label>
      <div className="field">
        <input id={`${fieldIds}-event-types`} value={eventTypes} disabled={busy} onChange={(e) => setEventTypes(e.target.value)} placeholder="script.done, push" />
      </div>

      <label className="lbl" htmlFor={`${fieldIds}-filter`}>{t("正文过滤（每行 字段=值，点号写路径，留空不过滤）")}</label>
      <div className="field">
        <textarea id={`${fieldIds}-filter`} rows={2} value={filterText} disabled={busy} onChange={(e) => setFilterText(e.target.value)} placeholder={"status=done\nmeta.env=prod"} />
      </div>

      <label className="lbl" htmlFor={`${fieldIds}-max-pending`}>{t("未完成任务数上限")}</label>
      <div className="field wh-num-field">
        <input
          id={`${fieldIds}-max-pending`}
          type="number"
          min={1}
          max={MAX_PENDING_RUNS_LIMIT}
          step={1}
          value={maxPending}
          disabled={busy}
          aria-invalid={parsedMaxPending === null}
          aria-describedby={parsedMaxPending === null ? `${fieldIds}-max-pending-err` : undefined}
          onChange={(e) => {
            setMaxPending(e.target.value);
            setError(null);
          }}
        />
      </div>
      {parsedMaxPending === null ? (
        <div className="badline wh-field-err" id={`${fieldIds}-max-pending-err`} role="alert">
          {t("请填写 1–{max} 的整数", { max: MAX_PENDING_RUNS_LIMIT })}
        </div>
      ) : null}

      <div className="sfoot">
        {error ? <span className="badline" role="alert">{error}</span> : null}
        <span className="sp" />
        <button type="button" className="hob-btn" disabled={busy} onClick={onCancel}>{t("取消")}</button>
        <button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void submit()}>
          {editing ? t("保存") : t("新建")}
        </button>
      </div>
    </div>
  );

  return inline ? formContent : <Group>{formContent}</Group>;
}

function TriggerRow({
  webhook,
  assistants,
  baseUrl,
  onChange,
  onCredential,
  onSaved,
}: {
  webhook: WebhookView;
  assistants: AssistantSummary[];
  baseUrl: string;
  onChange: () => void;
  onCredential: (credential: WebhookCredential) => void;
  onSaved: (updated: { webhook: WebhookView; credential?: WebhookCredential }) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const url = `${baseUrl}${webhook.endpointPath}`;
  const singleLimit = webhook.maxPendingRuns ?? DEFAULT_MAX_PENDING_RUNS;

  const act = async (run: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try { await run(); onChange(); }
    catch (caught) { setError(errText(caught)); }
    finally { setBusy(false); }
  };

  if (editing) {
    return (
      <div className="wh-item">
        <TriggerForm
          assistants={assistants}
          editing={webhook}
          inline
          onDone={(updated) => {
            setEditing(false);
            onSaved(updated);
          }}
          onCancel={() => setEditing(false)}
        />
      </div>
    );
  }

  return (
    <div className="wh-item">
      <div className="wh-card">
        <div className="wh-card-head">
          <div className="wh-card-title-row">
            <strong className="wh-card-name">{webhook.name}</strong>
            <span className={webhook.enabled ? "wh-badge on" : "wh-badge off"}>
              {webhook.enabled ? t("启用中") : t("已停用")}
            </span>
          </div>
          <div className="wh-card-meta">
            <span>{webhook.delivery === "job" ? t("创建任务") : t("发送消息")}</span>
            <span>·</span>
            <span>{webhook.auth === "hmac" ? "HMAC-SHA256" : "Bearer"}</span>
            <span>·</span>
            <span>{t("{n} 次投递", { n: webhook.deliveryCount })}</span>
            <span>·</span>
            <span>{t("单条并发 {pending}/{limit}", { pending: webhook.pendingRuns, limit: singleLimit })}</span>
          </div>
        </div>

        <div className="wh-kv-list">
          <div className="wh-kv-row">
            <span className="wh-kv-k">{t("入站地址")}</span>
            <div className="wh-kv-v">
              <code className="wh-mono">{url}</code>
              <button
                type="button"
                className="hob-icon-btn"
                title={t("复制")}
                aria-label={t("复制")}
                onClick={() => copyWithNotice(url)}
              >
                <Icon name="copy" size={14} />
              </button>
            </div>
          </div>

          <div className="wh-kv-row">
            <span className="wh-kv-k">{t("密钥")}</span>
            <div className="wh-kv-v">
              <code className="wh-mono">{webhook.secretMasked}</code>
              <span className="wh-kv-note">
                {t("本机加密保存，界面仅在新建、更换密钥或切换鉴权方式时展示一次")}
              </span>
            </div>
          </div>

          {webhook.instruction.trim() ? (
            <div className="wh-kv-row">
              <span className="wh-kv-k">{t("说明")}</span>
              <div className="wh-kv-v">
                <span className="wh-instruction-text">{webhook.instruction.trim()}</span>
              </div>
            </div>
          ) : null}

          {webhook.eventTypes?.length ? (
            <div className="wh-kv-row">
              <span className="wh-kv-k">{t("仅接收以下事件")}</span>
              <div className="wh-kv-v">
                <span className="wh-mono">{webhook.eventTypes.join(", ")}</span>
              </div>
            </div>
          ) : null}

          {webhook.payloadFilter && Object.keys(webhook.payloadFilter).length ? (
            <div className="wh-kv-row">
              <span className="wh-kv-k">{t("正文过滤")}</span>
              <div className="wh-kv-v">
                <span className="wh-mono">
                  {Object.entries(webhook.payloadFilter).map(([field, value]) => `${field}=${value}`).join(", ")}
                </span>
              </div>
            </div>
          ) : null}
        </div>

        <div className="wh-card-actions">
          <button
            type="button"
            className="hob-btn hob-btn-sm"
            disabled={busy}
            onClick={() => void act(async () => {
              await testWebhook(webhook.id);
              setNotice(webhook.delivery === "message" ? t("已试运行一次，请查看助手对话") : t("已试运行一次，请查看任务列表"));
            })}
          >
            {t("试运行")}
          </button>
          <button
            type="button"
            className="hob-btn hob-btn-sm"
            disabled={busy}
            onClick={() => void act(() => patchWebhook(webhook.id, { enabled: !webhook.enabled }))}
          >
            {webhook.enabled ? t("停用") : t("启用")}
          </button>
          <button type="button" className="hob-btn hob-btn-sm" onClick={() => setEditing(true)}>
            {t("修改")}
          </button>
          <button
            type="button"
            className="hob-btn hob-btn-sm"
            disabled={busy}
            onClick={() => void act(async () => { onCredential(await rotateWebhookSecret(webhook.id)); })}
          >
            {t("更换密钥")}
          </button>
          <button
            type="button"
            className="hob-btn hob-btn-sm hob-btn-danger-quiet wh-delete-btn"
            disabled={busy}
            onClick={() => {
              if (!confirm(t("删除「{name}」？发送方将立即收到 404。", { name: webhook.name }))) return;
              void act(() => deleteWebhook(webhook.id));
            }}
          >
            {t("删除")}
          </button>
        </div>

        {error ? <div className="badline wh-card-err" role="alert">{error}</div> : null}
      </div>
    </div>
  );
}

/** 助手分组头部里的「Webhook 总并发上限」行内编辑控件。 */
function AssistantLimitControl({
  group,
  assistantName,
  onChanged,
  onAlertChange,
}: {
  group: AssistantWebhookGroup;
  assistantName: string;
  onChanged: () => void;
  onAlertChange: (alert: string | null) => void;
}) {
  const [draft, setDraft] = useState(String(group.maxPendingRuns));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(String(group.maxPendingRuns));
  }, [group.maxPendingRuns]);

  const parsed = parsePendingRunsLimit(draft);
  const valid = parsed !== null;
  const dirty = draft.trim() !== String(group.maxPendingRuns);
  const clientError = !valid ? t("请填写 1–{max} 的整数", { max: MAX_PENDING_RUNS_LIMIT }) : null;
  const alertText = error ?? clientError;

  useEffect(() => {
    onAlertChange(alertText);
  }, [alertText, onAlertChange]);

  useEffect(() => () => onAlertChange(null), [onAlertChange]);

  const saveLimit = async (next: number | null) => {
    setBusy(true);
    setError(null);
    try {
      await patchWebhookAssistantLimit(group.assistantId, next);
      setNotice(
        next === null || next === DEFAULT_ASSISTANT_MAX_PENDING_RUNS
          ? t("已恢复默认总并发上限（{n}）", { n: DEFAULT_ASSISTANT_MAX_PENDING_RUNS })
          : t("已将总并发上限设为 {n}", { n: next }),
      );
      onChanged();
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="wh-limit-ctrl" onClick={(e) => e.stopPropagation()}>
      <label className="wh-limit-label" htmlFor={`wh-limit-${group.assistantId}`}>
        {t("总并发上限")}
      </label>
      <input
        id={`wh-limit-${group.assistantId}`}
        className="wh-limit-input"
        type="number"
        min={1}
        max={MAX_PENDING_RUNS_LIMIT}
        step={1}
        value={draft}
        disabled={busy}
        aria-label={t("{name}的总并发上限", { name: assistantName })}
        aria-invalid={!valid || Boolean(error)}
        onChange={(e) => {
          setDraft(e.target.value);
          setError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && dirty && parsed !== null && !busy) {
            e.preventDefault();
            void saveLimit(parsed);
          }
        }}
      />
      {dirty ? (
        <button
          type="button"
          className="hob-btn hob-btn-sm hob-btn-primary"
          disabled={busy || !valid}
          onClick={() => { if (parsed !== null) void saveLimit(parsed); }}
        >
          {t("保存")}
        </button>
      ) : group.customizedLimit ? (
        <button
          type="button"
          className="hob-btn hob-btn-sm"
          disabled={busy}
          title={t("恢复默认（{n}）", { n: DEFAULT_ASSISTANT_MAX_PENDING_RUNS })}
          onClick={() => void saveLimit(null)}
        >
          {t("默认")}
        </button>
      ) : null}
    </div>
  );
}

/** 单个助手的折叠卡片：默认折叠，手动点击展开查看该助手下的所有 Webhook。 */
function AssistantWebhookGroupCard({
  group,
  expanded,
  onToggle,
  assistants,
  baseUrl,
  onChange,
  onCredential,
  onSaved,
  onCreateForAssistant,
}: {
  group: AssistantWebhookGroup;
  expanded: boolean;
  onToggle: () => void;
  assistants: AssistantSummary[];
  baseUrl: string;
  onChange: () => void;
  onCredential: (credential: WebhookCredential) => void;
  onSaved: (updated: { webhook: WebhookView; credential?: WebhookCredential }) => void;
  onCreateForAssistant: (assistantId: string) => void;
}) {
  const [limitAlert, setLimitAlert] = useState<string | null>(null);
  const title = group.deleted ? t("已删除助手") : (group.assistant?.name ?? group.assistantId);

  return (
    <Group>
      <div className="group-card wh-group-card">
        <div className={expanded || limitAlert ? "wh-group-head open" : "wh-group-head"}>
          <button
            type="button"
            className="wh-group-toggle"
            aria-expanded={expanded}
            onClick={onToggle}
          >
            <span className={expanded ? "wh-chevron open" : "wh-chevron"} aria-hidden="true">
              <Icon name="down" size={14} />
            </span>
            <span className="wh-group-avatar" aria-hidden="true">
              {group.assistant ? (
                <Avatar assistantId={group.assistant.id} sprite={group.assistant.sprite} size={28} />
              ) : (
                <span className="wh-group-deleted-ico"><Icon name="user" size={16} /></span>
              )}
            </span>
            <span className="wh-group-info">
              <span className="wh-group-title-row">
                <strong className="wh-group-name">{title}</strong>
                <span className="wh-count-chip">
                  {t("{enabled}/{total} 条启用", { enabled: group.enabledCount, total: group.totalCount })}
                </span>
                <span className={group.pendingRuns > 0 ? "wh-pending-chip active" : "wh-pending-chip"}>
                  {t("活跃 {pending}/{limit}", { pending: group.pendingRuns, limit: group.maxPendingRuns })}
                </span>
              </span>
              {group.assistant?.duty ? (
                <span className="wh-group-duty">{group.assistant.duty}</span>
              ) : group.deleted ? (
                <span className="wh-group-duty">{t("所属助手已删除，可保留排查或清理")}</span>
              ) : null}
            </span>
          </button>
          {!group.deleted ? (
            <AssistantLimitControl group={group} assistantName={title} onChanged={onChange} onAlertChange={setLimitAlert} />
          ) : null}
        </div>

        {!group.deleted && limitAlert ? (
          <div className={expanded ? "wh-limit-alert open" : "wh-limit-alert"} role="alert">
            <span className="badline wh-limit-err">{limitAlert}</span>
          </div>
        ) : null}

        {expanded ? (
          <div className="wh-group-body">
            {group.webhooks.length ? (
              group.webhooks.map((webhook) => (
                <TriggerRow
                  key={webhook.id}
                  webhook={webhook}
                  assistants={assistants}
                  baseUrl={baseUrl}
                  onChange={onChange}
                  onCredential={onCredential}
                  onSaved={onSaved}
                />
              ))
            ) : (
              <div className="wh-group-empty">
                <span className="note">{t("这个助手还没有 Webhook。")}</span>
                {!group.deleted ? (
                  <button
                    type="button"
                    className="hob-btn hob-btn-sm"
                    onClick={() => onCreateForAssistant(group.assistantId)}
                  >
                    {t("新建 Webhook")}
                  </button>
                ) : null}
              </div>
            )}
          </div>
        ) : null}
      </div>
    </Group>
  );
}

export function WebhooksSection() {
  const s = useApp();
  const assistants = s.assistants;
  const [view, setView] = useState<WebhooksView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creatingFor, setCreatingFor] = useState<string | null>(null);
  const [credential, setCredential] = useState<WebhookCredential | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [filterAssistant, setFilterAssistant] = useState<string>(ALL_ASSISTANTS_FILTER);
  /** 默认全部折叠：只记录用户手动展开（或新建/跨组编辑成功后自动展开）的助手 id。 */
  const [expandedAssistants, setExpandedAssistants] = useState<Set<string>>(() => new Set());

  const refresh = async () => {
    try {
      setView(await loadWebhooks());
      setError(null);
    } catch (caught) {
      setError(errText(caught));
    }
  };
  // 这一页开着的时候事件一来就重拉（投递记录会在后台变）
  const tick = s.webhookTick;
  useEffect(() => { void refresh(); }, [tick]);

  const byId = new Map((view?.webhooks ?? []).map((webhook) => [webhook.id, webhook]));
  const allGroups = view ? buildAssistantWebhookGroups(view, assistants, ALL_ASSISTANTS_FILTER) : [];
  const hasDeletedGroup = allGroups.some((group) => group.deleted);
  const effectiveFilter = view
    ? normalizeAssistantFilter(filterAssistant, assistants, hasDeletedGroup)
    : filterAssistant;

  useEffect(() => {
    if (view && effectiveFilter !== filterAssistant) {
      setFilterAssistant(effectiveFilter);
    }
  }, [view, effectiveFilter, filterAssistant]);

  const visibleGroups = view ? buildAssistantWebhookGroups(view, assistants, effectiveFilter) : [];
  const recent = view ? filterAttemptsByAssistant(view.attempts, view.webhooks, assistants, effectiveFilter) : [];

  const countByAssistant = new Map<string, number>();
  for (const group of allGroups) countByAssistant.set(group.assistantId, group.totalCount);

  const filterOptions = [
    { value: ALL_ASSISTANTS_FILTER, label: t("全部助手") },
    ...assistants.map((assistant) => {
      const n = countByAssistant.get(assistant.id) ?? 0;
      return {
        value: assistant.id,
        label: n > 0 ? `${assistant.name} (${n})` : assistant.name,
      };
    }),
    ...(hasDeletedGroup
      ? [{ value: DELETED_ASSISTANT_GROUP_ID, label: `${t("已删除助手")} (${countByAssistant.get(DELETED_ASSISTANT_GROUP_ID) ?? 0})` }]
      : []),
  ];

  const toggleGroup = (assistantId: string) => {
    setExpandedAssistants((prev) => {
      const next = new Set(prev);
      if (next.has(assistantId)) next.delete(assistantId);
      else next.add(assistantId);
      return next;
    });
  };

  const handleSaved = (updated: { webhook: WebhookView; credential?: WebhookCredential }) => {
    if (updated.credential) setCredential(updated.credential);
    setExpandedAssistants((prev) => {
      const next = new Set(prev);
      next.add(updated.webhook.assistantId);
      return next;
    });
    void refresh();
  };

  const openCreate = (preferredAssistantId?: string) => {
    const chosen = preferredAssistantId
      ?? (effectiveFilter !== ALL_ASSISTANTS_FILTER && effectiveFilter !== DELETED_ASSISTANT_GROUP_ID
        ? effectiveFilter
        : assistants[0]?.id ?? "");
    setCreatingFor(chosen);
  };

  const creating = creatingFor !== null;
  const visibleTotalWebhooks = visibleGroups.reduce((sum, group) => sum + group.totalCount, 0);

  return (
    <>
      <PageHead
        title={t("Webhook")}
        desc={t("其他程序向固定地址发送一条 JSON 后，Hob 会按此处的设置为助手创建任务或发送消息。适用于手机脚本、GitHub、路由器等。")}
        actions={view && !creating ? (
          <button type="button" className="hob-btn hob-btn-primary" onClick={() => openCreate()}>
            {t("新建 Webhook")}
          </button>
        ) : null}
      />

      {error ? (
        <Group>
          <div className="group-card wh-empty">
            <div className="badline" role="alert">{error}</div>
          </div>
        </Group>
      ) : null}
      {!view && !error ? <DelayedSkeleton /> : null}

      {credential ? <CredentialPanel credential={credential} onClose={() => setCredential(null)} /> : null}

      {creating ? (
        <TriggerForm
          assistants={assistants}
          defaultAssistantId={creatingFor || undefined}
          onDone={(created) => {
            setCreatingFor(null);
            handleSaved(created);
          }}
          onCancel={() => setCreatingFor(null)}
        />
      ) : null}

      {view ? (
        <Group>
          <div className="wh-toolbar">
            <div className="wh-filter-wrap">
              <span className="wh-filter-label">{t("按助手筛选")}</span>
              <Select
                className="wh-filter-select"
                value={effectiveFilter}
                onChange={setFilterAssistant}
                options={filterOptions}
                aria-label={t("按助手筛选")}
              />
            </div>
            <div className="wh-toolbar-meta">
              {t("{groups} 位助手 · {total} 条 Webhook（点击助手展开）", {
                groups: visibleGroups.length,
                total: visibleTotalWebhooks,
              })}
            </div>
          </div>
        </Group>
      ) : null}

      {view && !visibleGroups.length && !allGroups.length && !view.webhooks.length && !creating ? (
        <Group>
          <div className="group-card wh-empty">
            <div className="note">{t("暂无 Webhook。请点击右上角「新建 Webhook」创建，再将地址和密钥填写到发送方。")}</div>
            <button type="button" className="hob-btn hob-btn-primary" onClick={() => openCreate()}>
              {t("新建 Webhook")}
            </button>
          </div>
        </Group>
      ) : null}

      {visibleGroups.map((group) => (
        <AssistantWebhookGroupCard
          key={group.assistantId}
          group={group}
          expanded={expandedAssistants.has(group.assistantId)}
          onToggle={() => toggleGroup(group.assistantId)}
          assistants={assistants}
          baseUrl={view!.baseUrl}
          onChange={() => void refresh()}
          onCredential={setCredential}
          onSaved={handleSaved}
          onCreateForAssistant={(id) => openCreate(id)}
        />
      ))}

      {recent.length ? (
        <Group>
          <div className="lbl">{t("最近的投递")}</div>
          <div className="note">
            {t("最多显示最近 100 条。每个地址一分钟最多 {n} 条；没写投递 id 的每次都会跑，带了同一个 id 的只跑一次。", { n: view!.rateLimit })}
          </div>
          <div className="group-card wh-attempts-card">
            {recent.map((attempt) => {
              const details = [attempt.eventName, attempt.runId, attempt.reason].filter(Boolean).join(" · ");
              return (
                <div className="wh-attempt-row" key={attempt.id}>
                  <span className={`wh-outcome ${attempt.outcome}`}>
                    {OUTCOME_LABEL[attempt.outcome]?.() ?? attempt.outcome}
                  </span>
                  <div className="wh-attempt-main">
                    <div className="wh-attempt-top">
                      <span className="wh-attempt-name">{byId.get(attempt.webhookId)?.name ?? attempt.webhookId}</span>
                      <span className="wh-attempt-code">HTTP {attempt.status}</span>
                    </div>
                    {details ? <div className="wh-attempt-sub">{details}</div> : null}
                  </div>
                  <span className="wh-attempt-time">{timeText(attempt.at)}</span>
                </div>
              );
            })}
          </div>
        </Group>
      ) : null}

      <Group>
        <div className="group-card wh-guide-card">
          <button
            type="button"
            className="disclosure-row"
            aria-expanded={guideOpen}
            onClick={() => setGuideOpen((open) => !open)}
          >
            <span className="disclosure-label">{t("发送方配置示例")}</span>
            <Icon name="down" size={14} />
          </button>
          {guideOpen ? (
            <div className="wh-guide-body">
              <div className="note">
                {t("往入站地址 POST，Bearer 模式把密钥放 Authorization: Bearer <密钥>；HMAC 模式用签名密钥对原始请求正文算 HMAC-SHA256，放 X-Webhook-Signature: sha256=<值>。")}
              </div>
              <div className="note">
                {t("密钥通过本机 AES-256-GCM 密文保存在 webhooks.json（主密钥 0600 权限存于 webhook-key），磁盘不落明文；界面仅在新建、更换密钥或切换鉴权方式时展示一次。")}
              </div>
              <div className="note">
                {t("每条 Webhook 与每个助手都有独立的未完成任务并发上限（默认均为 3），防单源挤爆也防多源并发压垮助手。")}
              </div>
              <div className="note">
                {t("去重 id 放 X-Webhook-Id 或 Idempotency-Key，事件类型放 X-Webhook-Event。\n正文最多 {n} KB。", { n: Math.round((view?.maxBodyBytes ?? 262144) / 1024) })}
              </div>
              <div className="note">
                {t("地址里的主机名跟着你打开 Hob 的地址走（反代后面也对）。想固定成别的，设环境变量 HOB_WEBHOOK_BASE_URL 后重启 Hob。")}
              </div>
              <div className="note">
                {t("Hob 自己要能从这个地址收到请求：只在局域网里用时，手机和 Hob 要在同一个网段。")}
              </div>
            </div>
          ) : null}
        </div>
      </Group>
    </>
  );
}
