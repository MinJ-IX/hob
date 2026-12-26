// 左上「+」的菜单（新建助手 / 建群）和建群对话框。
import { Select } from "./Select.tsx";
import { canHost } from "../account.ts";
import { DialogShell } from "./DialogShell.tsx";
import { CwdInput } from "./ComputersSettings.tsx";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AssistantSummary, Group } from "../../../shared/types.ts";
import { useMenu } from "./use-menu.ts";
import { Icon } from "../icons.tsx";
import { Avatar } from "../sprites.tsx";
import { createGroup, newAssistant, useApp } from "../store.ts";
import { closeGroupCreate, isGroupCreateDirty, openGroupCreate, updateGroupCreate, useGroupCreateState } from "../ui-state.ts";
import { t } from "../../../shared/i18n.ts";

/** 左上角的「+」：新建助手或建群。 */
export function PlusButton({ size = 18 }: { size?: number }) {
  const menu = useMenu();
  return (
    <>
      <button
        className="hob-icon-btn"
        title={t("新建助手或建群")}
        aria-haspopup="menu"
        aria-expanded={menu.menu !== null}
        onClick={(event) => menu.toggle("plus", event.currentTarget)}
      >
        <Icon name="plus" size={size} />
      </button>
      {menu.menu ? createPortal(
        <div className="amenu" ref={menu.box} role="menu">
          <button role="menuitem" onClick={() => { menu.close(); newAssistant(); }}>{t("新建助手")}</button>
          <button role="menuitem" onClick={() => { const anchor = menu.menu?.anchor; menu.close(); anchor?.focus(); openGroupCreate(); }}>{t("建群")}</button>
        </div>,
        document.body,
      ) : null}
    </>
  );
}

/** 成员列表的两段：先列没收起的助手，再列收起的助手。收起的助手也能进群。 */
export function memberSections(assistants: AssistantSummary[]): { open: AssistantSummary[]; hidden: AssistantSummary[] } {
  return { open: assistants.filter((a) => !a.hidden), hidden: assistants.filter((a) => a.hidden) };
}

/** 照着已有的群建：成员和群主照那个群勾好；群名和负责什么不带过来，用户自己填。 */
export function membersOfGroup(group: Group): { members: string[]; ownerId: string } {
  return { members: [...group.members], ownerId: group.ownerId };
}

/** 提交前的字段检查：分别返回群名和成员错误。 */
export function groupFieldErrors(name: string, members: string[]): { name: string | null; members: string | null } {
  return {
    name: !name.trim() ? t("请为群命名。") : null,
    members: !members.length ? t("至少选一个助手。") : null,
  };
}

/** 提交前的检查：返回要显示的错误，没有错误返回 null。 */
export function draftError(name: string, members: string[]): string | null {
  const errs = groupFieldErrors(name, members);
  return errs.name ?? errs.members;
}

/** 建群时交给服务端的字段。 */
export function createBody(name: string, purpose: string, members: string[], ownerId: string, cwd = "") {
  const trimmedCwd = cwd.trim();
  return {
    name: name.trim(),
    purpose: purpose.trim(),
    ownerId: ownerId || members[0]!,
    members,
    ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
  };
}

export function MemberList({ assistants, members, ownerId, onToggle, onOwner, labelledBy, describedBy, invalid }: {
  assistants: AssistantSummary[];
  members: string[];
  ownerId: string;
  onToggle: (id: string) => void;
  onOwner: (id: string) => void;
  labelledBy?: string;
  describedBy?: string;
  invalid?: boolean;
}) {
  const { open, hidden } = memberSections(assistants);
  const rows = (list: AssistantSummary[]) => list.map((a) => {
    const on = members.includes(a.id);
    const owner = on && (ownerId || members[0]) === a.id;
    return (
      <div key={a.id} className={`gc-row${on ? " on" : ""}`}>
        <button type="button" className="gc-pick" aria-pressed={on} onClick={() => onToggle(a.id)}>
          <span className="gc-check">{on ? <Icon name="check" size={13} w={2.4} /> : null}</span>
          <Avatar assistantId={a.id} sprite={a.sprite} size={30} />
          <span className="gc-text"><strong>{a.name}</strong><small>{t(a.duty)}</small></span>
        </button>
        {on ? (
          <button type="button" className={`gc-owner${owner ? " is" : ""}`} disabled={owner} onClick={() => onOwner(a.id)}>
            {owner ? t("群主") : t("设为群主")}
          </button>
        ) : null}
      </div>
    );
  });
  return (
    <div
      className="gcreate-members"
      role="group"
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      aria-invalid={invalid || undefined}
    >
      {rows(open)}
      {hidden.length ? <div className="gc-sect">{t("收起的助手")}</div> : null}
      {hidden.length ? rows(hidden) : null}
    </div>
  );
}

/** 建群：选成员（至少一个助手）、选群主、填群名和负责什么；也可以照着一个已有的群勾。 */
export function NewGroupDialog({ onClose }: { onClose: () => void }) {
  const s = useApp();
  const draft = useGroupCreateState();
  const { name, purpose, cwd, members, ownerId, from, error, submitted, confirmDiscard } = draft;
  const [busy, setBusy] = useState(false);
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const membersWrapRef = useRef<HTMLDivElement>(null);
  const returnToNameRef = useRef(false);
  const dirty = isGroupCreateDirty(draft);
  const fieldErrors = submitted ? groupFieldErrors(name, members) : { name: null, members: null };

  useEffect(() => {
    if (confirmDiscard) {
      const raf = requestAnimationFrame(() => keepEditingRef.current?.focus());
      return () => cancelAnimationFrame(raf);
    }
    if (returnToNameRef.current) {
      returnToNameRef.current = false;
      const raf = requestAnimationFrame(() => nameInputRef.current?.focus());
      return () => cancelAnimationFrame(raf);
    }
  }, [confirmDiscard]);

  const requestClose = () => {
    if (busy) return;
    if (confirmDiscard) {
      returnToNameRef.current = true;
      updateGroupCreate({ confirmDiscard: false });
      return;
    }
    if (!dirty) {
      closeGroupCreate(true);
      onClose();
      return;
    }
    updateGroupCreate({ confirmDiscard: true });
  };

  const discardAndClose = () => {
    closeGroupCreate(true);
    onClose();
  };

  const toggle = (id: string) => {
    const next = members.includes(id) ? members.filter((x) => x !== id) : [...members, id];
    const nextOwner = next.includes(ownerId) ? ownerId : (next[0] ?? "");
    updateGroupCreate({ members: next, ownerId: nextOwner, confirmDiscard: false });
  };

  const clone = (gid: string) => {
    const group = s.groups.find((g) => g.id === gid);
    if (!group) {
      updateGroupCreate({ from: gid, confirmDiscard: false });
      return;
    }
    const picked = membersOfGroup(group);
    updateGroupCreate({ from: gid, members: picked.members, ownerId: picked.ownerId, error: null, confirmDiscard: false });
  };

  const submit = async () => {
    const problems = groupFieldErrors(name, members);
    updateGroupCreate({ submitted: true, error: null });
    if (problems.name) {
      nameInputRef.current?.focus();
      nameInputRef.current?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    if (problems.members) {
      const firstBtn = membersWrapRef.current?.querySelector<HTMLButtonElement>(".gc-pick");
      firstBtn?.focus();
      membersWrapRef.current?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    setBusy(true);
    const failure = await createGroup(createBody(name, purpose, members, ownerId, cwd));
    setBusy(false);
    if (failure) updateGroupCreate({ error: t("建群失败：{error}", { error: failure }) });
    else {
      closeGroupCreate(true);
      onClose();
    }
  };

  // 照着建的下拉只列群：话题不是能照着建的东西
  const clones = s.groups.filter((g) => !g.parentId);

  return <DialogShell label={t("新建群")} title={t("新建群")} noValidate onClose={requestClose} onSubmit={(event) => { event.preventDefault(); void submit(); }} actions={confirmDiscard ? (
        <div className="gcreate-discard" role="alertdialog" aria-label={t("放弃未保存的内容？")}>
          <span>{t("放弃未保存的内容？")}</span>
          <div className="gcreate-discard-acts">
            <button ref={keepEditingRef} type="button" className="hob-btn hob-btn-sm" onClick={() => { returnToNameRef.current = true; updateGroupCreate({ confirmDiscard: false }); }}>{t("继续编辑")}</button>
            <button type="button" className="hob-btn hob-btn-sm hob-btn-danger" onClick={discardAndClose}>{t("放弃更改")}</button>
          </div>
        </div>
      ) : (
        <><button type="button" className="hob-btn" onClick={requestClose}>{t("取消")}</button><button type="submit" className="hob-btn hob-btn-primary" disabled={busy}>{t("建群")}</button></>
      )}>
        {clones.length ? (
          <label className="gcreate-field">
            <span>{t("沿用已有群的设置创建")}</span>
            <Select value={from} onChange={clone} options={[{ value: "", label: t("不沿用，自行选择成员") }, ...clones.map((g) => ({ value: g.id, label: t("沿用「{name}」创建", { name: g.name }) }))]} />
          </label>
        ) : null}
        <div className="gcreate-field">
          <label htmlFor="gcreate-name">{t("群名")}</label>
          <input
            ref={nameInputRef}
            id="gcreate-name"
            autoFocus
            required
            aria-required="true"
            aria-invalid={fieldErrors.name ? true : undefined}
            aria-describedby={fieldErrors.name ? "gcreate-name-error" : undefined}
            value={name}
            placeholder={t("按用途命名，例如「家庭服务器」")}
            onChange={(event) => updateGroupCreate({ name: event.target.value, confirmDiscard: false })}
          />
          {fieldErrors.name ? <div id="gcreate-name-error" className="gcreate-error" role="alert">{fieldErrors.name}</div> : null}
        </div>
        <label className="gcreate-field">
          <span>{t("职责")}</span>
          <input value={purpose} placeholder={t("一句话，如「NAS 和服务器上的存储和备份」")} onChange={(event) => updateGroupCreate({ purpose: event.target.value, confirmDiscard: false })} />
        </label>
        {canHost(s.me) || s.computers?.length ? <div className="gcreate-field">
          <span>{t("工作目录（可选）")}</span>
          <CwdInput label={t("工作目录（可选）")} host={canHost(s.me)} value={cwd} onChange={(next) => updateGroupCreate({ cwd: next, confirmDiscard: false })} />
        </div> : null}
        <div ref={membersWrapRef}>
          <div className="gcreate-label" id="gcreate-members-label">{t("成员")}</div>
          {fieldErrors.members ? <div id="gcreate-members-error" className="gcreate-error" role="alert">{fieldErrors.members}</div> : null}
          <MemberList
            assistants={s.assistants}
            members={members}
            ownerId={ownerId}
            onToggle={toggle}
            onOwner={(id) => updateGroupCreate({ ownerId: id })}
            labelledBy="gcreate-members-label"
            describedBy={fieldErrors.members ? "gcreate-members-error" : undefined}
            invalid={Boolean(fieldErrors.members)}
          />
        </div>
        <div className="gcreate-note">{t("收起的助手也可以选择。同一个助手在多个群中共用记忆、技能和规则，各群的对话相互独立。")}</div>
        {error ? <div className="gcreate-error" role="alert">{error}</div> : null}
      </DialogShell>;
}
