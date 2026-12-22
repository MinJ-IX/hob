import type { Frame, Page } from "playwright-core";
import { inspectPageTargetIdentity, pageFunction } from "./desktop-tools.ts";
import { displayHostOf, parseUrl, portOfUrl } from "./uri-match.ts";
import type { LoginTargetBinding } from "../../shared/types.ts";

export function origin(raw: string): string {
  const parsed = URL.parse(raw);
  return parsed && ["https:", "http:"].includes(parsed.protocol) ? parsed.origin : "about:blank";
}

export async function windows(page: Page) {
  const pages = page.context().pages();
  const ids = await Promise.all(pages.map(inspectPageTargetIdentity));
  return pages.map((p, i) => {
    const id = ids[i];
    const parent = id?.openerId ? ids.findIndex(v => v?.targetId === id.openerId && v?.browserContextId === id.browserContextId) : -1;
    return { id: i + 1, current: p === page, origin: origin(p.url()), opener: parent >= 0 ? parent + 1 : undefined,
      frames: p.frames().slice(1).map(f => origin(f.url())) };
  });
}

export type Selection = Pick<LoginTargetBinding, "form" | "usernameField" | "codeField" | "submitter" | "fillOnly">;
export type PageInfoPurpose = "login" | "new-password";
export interface PageInfoOptions {
  purpose?: PageInfoPurpose;
}
export type SubmitMode = "native" | "assistant";
export type InputInfo = { index: number; type: string; autocomplete: string; name: string; id: string; value: string; beforePassword: boolean; editable?: boolean; ref?: string };
export interface PageInfo {
  url: string; pageUrl: string; host: string; port: string; frameUrl: string; frameOrdinal: number;
  inputs: InputInfo[];
  usernameIndex?: number; passwordIndex?: number; otpIndex?: number;
  submitMode?: SubmitMode;
  targetBinding?: LoginTargetBinding;
  forms?: Form[]; selected?: Form; blocked?: string;
  windows?: Awaited<ReturnType<typeof windows>>; fedcm?: string;
}

const IGNORED_INPUT_TYPES = new Set(["button", "submit", "reset", "image", "checkbox", "hidden"]);
function isCredentialCandidateField(field: InputInfo): boolean {
  return Boolean(field.editable) && !IGNORED_INPUT_TYPES.has(field.type);
}
function isRecognizedCredentialField(field: InputInfo): boolean {
  if (!isCredentialCandidateField(field)) return false;
  return field.type === "password"
    || field.type === "email"
    || field.autocomplete.includes("username")
    || field.autocomplete.includes("one-time-code");
}
function isEditablePasswordField(field: InputInfo): boolean {
  return Boolean(field.editable) && field.type === "password";
}

// Keep node identity across reconnects, without writing markers into HTML. A replacement
// field at the same index is a new node, even when it has identical attributes.
async function scan(frame: Frame) {
  return frame.evaluate(pageFunction(() => {
    const doc = document as Document & { __hobLoginNodes?: WeakMap<Element, string> };
    const nodes = doc.__hobLoginNodes ??= new WeakMap();
    const ref = (el: Element) => {
      if (!nodes.has(el)) nodes.set(el, Array.from(crypto.getRandomValues(new Uint8Array(8)), n => n.toString(16).padStart(2, "0")).join(""));
      return nodes.get(el)!;
    };
    const visible = (el: Element) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === "visible" && !el.closest("[inert]");
    const inputs = Array.from(document.querySelectorAll("input"));
    const fields = inputs.map((el, index) => {
      const autocomplete = el.autocomplete.split(/\s+/).filter(v => ["username", "current-password", "new-password", "one-time-code", "webauthn", "email"].includes(v)).join(" ");
      const username = (autocomplete.split(" ").includes("username") || el.type === "email") && el.type !== "password";
      return { index, ref: ref(el), type: el.type, autocomplete, editable: visible(el) && !el.matches(":disabled") && !el.readOnly,
        value: username ? el.value : "", beforePassword: false, id: "", name: "" };
    });
    const forms = [...Array.from(document.forms), null].map(form => {
      const hasForm = form !== null;
      const controls = fields.filter(f => inputs[f.index]!.form === form);
      const shown = controls.filter(f => visible(inputs[f.index]!));
      const buttons = Array.from(document.querySelectorAll<HTMLInputElement | HTMLButtonElement>("button,input[type=submit],input[type=image]"))
        .filter(b => b.form === form && (b.type === "submit" || b.type === "image") && visible(b));
      const hasOtherControls = Array.from(document.querySelectorAll("select,textarea"))
        .some(c => (c as HTMLSelectElement | HTMLTextAreaElement).form === form && visible(c));
      const inSearch = Boolean(form?.closest('[role=search],search')) || shown.some(f => Boolean(inputs[f.index]!.closest('[role=search],search')));
      const formAction = form?.action || location.href;
      const formMethod = form?.method.toLowerCase() ?? "";
      const formTarget = form?.getAttribute("target") ?? document.querySelector("base")?.target ?? "";
      const explicitGetForm = Boolean(form && form.hasAttribute("method") && formMethod === "get");
      const formActionUnsafe = Boolean(form && URL.parse(formAction)?.origin !== location.origin);
      const formTargetUnsafe = Boolean(form && formTarget && formTarget !== "_self");
      const nativeSubmitSafe = Boolean(form && formMethod === "post" && !formActionUnsafe && !formTargetUnsafe && !form.noValidate);
      const destination = (b: HTMLButtonElement | HTMLInputElement) => {
        const action = b.hasAttribute("formaction") ? b.formAction : formAction;
        const method = b.hasAttribute("formmethod") ? b.formMethod.toLowerCase() : formMethod;
        const target = b.getAttribute("formtarget") ?? formTarget;
        const actionUnsafe = URL.parse(action)?.origin !== location.origin;
        const targetUnsafe = Boolean(target && target !== "_self");
        const explicitGet = b.hasAttribute("formmethod") && b.formMethod.toLowerCase() === "get";
        const explicitUnsafe = (b.hasAttribute("formaction") && actionUnsafe) || explicitGet || (b.hasAttribute("formtarget") && targetUnsafe);
        const safe = Boolean(form && b.type === "submit" && method === "post" && !actionUnsafe && !targetUnsafe && !form.noValidate && !b.formNoValidate);
        return { action, method, target, safe, explicitUnsafe };
      };
      const submitters = buttons.map(b => ({ ref: ref(b), disabled: b.matches(":disabled,[aria-disabled=true]"), ...destination(b) }));
      const newPasswordUnsafe = inSearch ||
        shown.some(f => f.type === "search") ||
        explicitGetForm ||
        formActionUnsafe ||
        formTargetUnsafe;
      const unsafe = newPasswordUnsafe ||
        controls.some(f => f.autocomplete.includes("new-password")) ||
        shown.some(f => ["radio", "file"].includes(f.type)) ||
        shown.filter(f => f.type === "password").length > 1 ||
        hasOtherControls;
      const containerRef = ref(form ?? document.documentElement);
      const signature = JSON.stringify([
        containerRef,
        hasForm,
        controls.map(f => [f.ref, f.type, f.autocomplete, inputs[f.index]!.name, f.editable]),
        submitters.map(s => [s.ref, s.action, s.method, s.target, s.safe, s.explicitUnsafe]),
        { action: formAction, method: formMethod, target: formTarget, nativeSubmitSafe, unsafe },
      ]);
      return {
        ref: containerRef, hasForm, fields: shown, submitters,
        action: formAction, method: formMethod, target: formTarget,
        nativeSubmitSafe, unsafe, newPasswordUnsafe, signature,
        ready: document.readyState, account: controls.find(f => f.value)?.value,
      };
    });
    return forms.filter(f => f.fields.length || f.submitters.length);
  }));
}
type Form = Awaited<ReturnType<typeof scan>>[number] & { frame: number; origin: string };

export function selectFields(info: PageInfo, form: Form, selection: Selection) {
  const editable = form.fields.filter(isCredentialCandidateField);
  const password = editable.find(f => f.type === "password");
  const texts = editable.filter(f => ["text","email","tel","number"].includes(f.type));
  const accounts = texts.filter(f => f.autocomplete.includes("username") || f.type === "email");
  const codes = texts.filter(f => f.autocomplete.includes("one-time-code"));
  const unknown = texts.filter(f => !accounts.includes(f) && !codes.includes(f));
  const account = accounts[0] ?? (unknown.length === 1 && !selection.codeField && selection.usernameField ? unknown[0] : undefined);
  const code = codes[0] ?? (unknown.length === 1 && selection.codeField ? unknown[0] : undefined);
  info.usernameIndex = account?.index;
  info.passwordIndex = password?.index;
  info.otpIndex = code?.index;
  info.submitMode = undefined;
  if (form.unsafe) return "unsafe_form";
  if (selection.usernameField && selection.usernameField === selection.codeField) return "field_changed";
  if (selection.usernameField && account?.ref !== selection.usernameField || selection.codeField && code?.ref !== selection.codeField) return "field_changed";
  if (editable.some(f => f !== account && f !== password && f !== code) || (account && account === code)) return "unknown_field";
  if (!editable.length) return "no_fields";
  const buttons = form.submitters;
  if (selection.submitter) {
    const button = buttons.find(b => b.ref === selection.submitter);
    if (!button) return buttons.length ? "select_submitter" : "no_submitter";
    if (!button.safe) return "unsafe_submitter";
    info.submitMode = selection.fillOnly ? "assistant" : "native";
    return undefined;
  }
  if (!form.nativeSubmitSafe && buttons.some(b => b.explicitUnsafe)) return "unsafe_submitter";
  if (buttons.length === 1 && buttons[0]!.explicitUnsafe) return "unsafe_submitter";
  if (selection.fillOnly === true) {
    info.submitMode = "assistant";
    return undefined;
  }
  if (form.nativeSubmitSafe && buttons.length > 1) return "select_submitter";
  if (form.nativeSubmitSafe && buttons.length === 1) {
    const button = buttons[0]!;
    if (button.safe) {
      info.submitMode = "native";
      return undefined;
    }
    info.submitMode = "assistant";
    return undefined;
  }
  info.submitMode = "assistant";
  return undefined;
}

function selectNewPasswordFields(info: PageInfo, form: Form) {
  const editable = form.fields.filter(isCredentialCandidateField);
  const password = editable.find(f => f.type === "password");
  const texts = editable.filter(f => ["text", "email", "tel", "number"].includes(f.type));
  const account = texts.find(f => f.autocomplete.includes("username") || f.type === "email");
  info.usernameIndex = account?.index;
  info.passwordIndex = password?.index;
  info.otpIndex = undefined;
  info.submitMode = "assistant";
  return form.newPasswordUnsafe ? "unsafe_form" : undefined;
}

export async function pageInfo(page: Page, selection: Selection = {}, options: PageInfoOptions = {}): Promise<PageInfo> {
  const purpose = options.purpose ?? "login";
  const frames = [page.mainFrame(), ...page.frames().filter(f => f !== page.mainFrame())];
  const forms = (await Promise.all(frames.map(async (frame, i) => {
    const raw = await scan(frame);
    return raw.map(form => ({ ...form, frame: i, origin: origin(frame.url()) }));
  }))).flat();
  let selected: Form | undefined;
  let candidates: Form[] = [];
  if (purpose === "new-password") {
    const mainOrigin = origin(page.url());
    const passwordCandidates = forms
      .filter(f => !f.newPasswordUnsafe && f.fields.some(isEditablePasswordField))
      .sort((a, b) => {
        const tierA = a.frame === 0 ? 0 : a.origin === mainOrigin ? 1 : 2;
        const tierB = b.frame === 0 ? 0 : b.origin === mainOrigin ? 1 : 2;
        if (tierA !== tierB) return tierA - tierB;
        const newPwA = a.fields.some(f => isEditablePasswordField(f) && f.autocomplete.includes("new-password")) ? 0 : 1;
        const newPwB = b.fields.some(f => isEditablePasswordField(f) && f.autocomplete.includes("new-password")) ? 0 : 1;
        if (newPwA !== newPwB) return newPwA - newPwB;
        return b.fields.filter(isEditablePasswordField).length - a.fields.filter(isEditablePasswordField).length;
      });
    candidates = passwordCandidates;
    selected = selection.form ? forms.find(f => f.ref === selection.form) : passwordCandidates[0] ?? forms[0];
  } else {
    const editableCandidates = forms.filter(f => !f.unsafe && f.fields.some(isCredentialCandidateField));
    const recognizedCandidates = editableCandidates.filter(f => f.fields.some(isRecognizedCredentialField));
    candidates = recognizedCandidates.length > 0 ? recognizedCandidates : editableCandidates;
    selected = selection.form ? forms.find(f => f.ref === selection.form) : candidates.length === 1 ? candidates[0] : forms[0];
  }
  const frame = frames[selected?.frame ?? 0]!;
  const url = frame.url(), parsed = parseUrl(url);
  const info: PageInfo = { url, pageUrl: page.url(), frameUrl: url, frameOrdinal: frames.filter(f => f.url() === url).indexOf(frame),
    host: parsed?.hostname ?? "", port: parsed ? portOfUrl(parsed) : "", inputs: selected?.fields ?? [], selected, forms };
  if (!selected) info.blocked = selection.form ? "form_changed" : "no_form";
  else if (purpose === "new-password") {
    info.blocked = selectNewPasswordFields(info, selected);
  } else {
    info.blocked = selectFields(info, selected, selection);
    if (!selection.form && candidates.length > 1) {
      info.blocked = "select_form";
      info.submitMode = undefined;
    }
  }
  return info;
}

export function describePage(info: PageInfo, reason?: string) {
  const formSubmitMode = (f: Form): SubmitMode | undefined => {
    if (f.unsafe) return undefined;
    if (info.selected?.ref === f.ref && info.submitMode) return info.submitMode;
    return f.nativeSubmitSafe && f.submitters.length === 1 && f.submitters[0]?.safe ? "native" : "assistant";
  };
  return JSON.stringify({ status: reason ? "blocked" : "observed", reason, origin: origin(info.url), submitMode: info.submitMode, windows: info.windows, fedcm: info.fedcm,
    forms: info.forms?.map(f => ({ form: f.ref, hasForm: f.hasForm, frame: f.frame, origin: f.origin, ready: f.ready, method: f.method, actionOrigin: origin(f.action),
      nativeSubmitSafe: f.nativeSubmitSafe, submitMode: formSubmitMode(f),
      fields: f.fields.map(({ref,type,autocomplete,editable}) => ({ref,type,autocomplete,editable})),
      submitters: f.submitters.map(({ref,disabled,safe,explicitUnsafe,method,action}) => ({ref,disabled,safe,explicitUnsafe,method,actionOrigin:origin(action)})) })) });
}
