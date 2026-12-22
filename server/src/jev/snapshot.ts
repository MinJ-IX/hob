// 页面快照与执行：从 jev-ultrafast 的 snapshot.js / browser.py 移植为 TypeScript，
// 用 Playwright 当前页 + CDP 会话工作，不新增 Python 依赖，也不改上游 playwright-cli / desktop-browser-* 文件。
import { createHash } from "node:crypto";
import type { CDPSession, Page } from "playwright-core";

export class StalePageError extends Error {}

export class JevActionError extends Error {
  constructor(message: string, readonly code: "select_unconfirmed" | "invalid_action" | "text_missing" = "invalid_action") {
    super(message);
  }
}

export interface JevAction {
  id: string;
  kind: "click" | "fill" | "select" | "scroll" | "wait";
  label: string;
  node?: number;
  role?: string;
  value?: string;
  delta?: number;
  current_value?: string;
  checked?: string | boolean;
  selected?: string;
  expanded?: string;
  rect?: { x: number; y: number; w: number; h: number };
}

export interface JevSnapshot {
  url: string;
  title: string;
  w: number;
  h: number;
  text: string;
  scroll: { y: number; height: number };
  actions: JevAction[];
  marker: unknown;
  page_key: unknown;
  guards: Record<string, unknown>;
  omitted_actions: number;
  fingerprint: string;
}

export const JEV_SNAPSHOT_SCRIPT = String.raw`(() => {
  if (!document.body) return null;
  const cache = window.__jevFast ||= {ids:new WeakMap(), nodes:new Map(), next:1};
  const identity = e => {
    if (!cache.ids.has(e)) cache.ids.set(e,cache.next++);
    const id=cache.ids.get(e); cache.nodes.set(id,e); return id;
  };
  for (const [id,e] of cache.nodes) if (!e.isConnected) cache.nodes.delete(id);
  const safe = e => !['pass' + 'word','file','hidden'].includes(e.type);
  const visible = e => !e.closest('[aria-hidden="true"],[inert]') &&
    e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true});
  const name = (e,seen=new Set()) => {
    if (!e || seen.has(e)) return '';
    seen.add(e);
    const referenced=(e.getAttribute('aria-labelledby')||'').split(/\s+/)
      .map(id=>name(document.getElementById(id),seen)).filter(Boolean).join(' ');
    return referenced || e.getAttribute('aria-label') ||
      [...(e.labels||[])].map(l=>name(l,seen)).filter(Boolean).join(' ') ||
      (['button','submit','reset'].includes(e.type) ? e.value : '') || e.getAttribute('alt') ||
      (e.tagName==='INPUT' ? '' : [...e.childNodes].map(n=>n.nodeType===3 ? n.textContent :
        n.nodeType===1 && n.getAttribute('aria-hidden')!=='true' ? name(n,seen) : '').join(' ').trim()) ||
      e.getAttribute('title') || e.getAttribute('placeholder') || '';
  };
  const roles=['button','link','checkbox','radio','switch','tab','menuitem','menuitemradio',
    'option','gridcell','combobox','textbox','searchbox','spinbutton'];
  const selector='a[href],button,input,textarea,select,summary,[contenteditable="true"],'+
    roles.map(role=>'[role="'+role+'"]').join(',');
  const role = e => {
    const explicit=e.getAttribute('role');
    if (roles.includes(explicit)) return explicit;
    if (e.tagName==='BUTTON' || e.tagName==='SUMMARY') return 'button';
    if (e.tagName==='A') return 'link';
    if (e.tagName==='SELECT') return 'combobox';
    if (e.tagName==='TEXTAREA' || e.isContentEditable) return 'textbox';
    if (e.tagName==='INPUT') {
      if (['checkbox','radio'].includes(e.type)) return e.type;
      if (['button','submit','reset','image'].includes(e.type)) return 'button';
      if (e.type==='search') return 'searchbox';
      if (e.type==='number') return 'spinbutton';
      if (['date','time','datetime-local','month','week'].includes(e.type)) return 'combobox';
      if (['text','email','url','tel'].includes(e.type)) return 'textbox';
    }
    return null;
  };
  cache.pageKey=()=>[performance.timeOrigin,location.href,scrollX,scrollY,innerWidth,innerHeight,
    [...document.querySelectorAll('input,textarea,select')].filter(safe)
      .map(e=>[identity(e),e.value,e.checked,e.selectedIndex,e.disabled,e.readOnly])];
  cache.guard=e=>{
    if (!e?.isConnected || !visible(e)) return null;
    const scope=e.closest('form,dialog,[role="dialog"],article,li,tr,[role="row"]') || e.parentElement;
    return [identity(e),role(e),name(e),e.value??null,e.checked??null,e.selectedIndex??null,
      e.readOnly??null,e.matches(':disabled'),e.getAttribute('aria-disabled'),
      e.getAttribute('aria-expanded'),e.getAttribute('aria-checked'),e.getAttribute('aria-selected'),
      e.getAttribute('href'),scope?.innerText?.slice(0,6000)||''];
  };
  const actions=[];
  for (const e of document.querySelectorAll(selector)) {
    if (!safe(e) || !visible(e) || e.matches(':disabled') || e.closest('[aria-disabled="true"]')) continue;
    const r=e.getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2, rname=role(e);
    if (!rname || r.width<=0 || r.height<=0 || x<0 || y<0 || x>=innerWidth || y>=innerHeight) continue;
    if (rname==='gridcell' && e.querySelector('button,[role="button"]')) continue;
    const base={node:identity(e),role:rname,label:name(e)||rname,
      rect:{x:r.x,y:r.y,w:r.width,h:r.height}};
    for (const key of ['checked','selected','expanded']) {
      const value=e.getAttribute('aria-'+key);
      if (value!==null) base[key]=value;
    }
    if (['checkbox','radio'].includes(e.type)) base.checked=String(e.checked);
    if (e.tagName==='SELECT') {
      for (const o of e.options) if (!o.selected && !o.disabled && !o.closest('optgroup[disabled]'))
        actions.push({...base,kind:'select',value:o.value,
          current_value:[...e.selectedOptions].map(o=>o.label).join(', '),label:base.label+' → '+o.label});
    } else {
      const editable=!e.readOnly && e.getAttribute('aria-readonly')!=='true' &&
        (['textbox','searchbox','spinbutton'].includes(rname) ||
          (rname==='combobox' && ['INPUT','TEXTAREA'].includes(e.tagName)));
      const value='value' in e ? String(e.value) :
        e.isContentEditable || rname==='combobox' ? e.innerText.trim() : '';
      actions.push({...base,kind:editable?'fill':'click',value});
      if (editable) actions.push({...base,kind:'click',value,label:'Open '+base.label});
    }
  }
  const words=[], walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
  const range=document.createRange(); let node,length=0;
  while ((node=walker.nextNode()) && length<6000) {
    const value=node.textContent.trim(), parent=node.parentElement;
    if (!value || !parent || parent.closest('script,style,noscript,template') || !visible(parent)) continue;
    range.selectNodeContents(node); const r=range.getBoundingClientRect();
    if (r.width>0 && r.height>0 && r.bottom>0 && r.top<innerHeight && r.right>0 && r.left<innerWidth) {
      words.push(value); length+=value.length;
    }
  }
  const text=words.join('\n').slice(0,6000), height=document.documentElement.scrollHeight;
  const page_key=cache.pageKey(), guards={};
  for (const a of actions) if (!(a.node in guards)) guards[a.node]=cache.guard(cache.nodes.get(a.node));
  // Compare meaning and identity. Geometry is always resolved and hit-tested just before input.
  const semantics=actions.map(({rect,...action})=>action);
  const marker=[performance.timeOrigin,location.href,scrollX,scrollY,innerWidth,innerHeight,
    document.title,text,semantics,page_key[6]];
  const omitted_actions=Math.max(0,actions.length-250);
  actions.splice(250);
  actions.forEach((a,i)=>a.id='e'+(i+1));
  if (scrollY+innerHeight<height-2) actions.push({id:'scroll_down',kind:'scroll',label:'Scroll down',delta:560});
  if (scrollY>0) actions.push({id:'scroll_up',kind:'scroll',label:'Scroll up',delta:-560});
  actions.push({id:'wait',kind:'wait',label:'Wait for the page to update'});
  return {url:location.href,title:document.title,w:innerWidth,h:innerHeight,text,
    scroll:{y:scrollY,height},actions,marker,page_key,guards,omitted_actions};
})()`;

export function fingerprintSnapshot(state: Pick<JevSnapshot, "url" | "text" | "actions" | "scroll">): string {
  const content = { url: state.url, text: state.text, actions: state.actions, scroll: state.scroll };
  return createHash("sha256").update(JSON.stringify(content)).digest("hex");
}

export interface JevDriver {
  observe(): Promise<JevSnapshot>;
  fresh(snapshot: JevSnapshot, action?: JevAction): Promise<boolean>;
  act(action: JevAction, snapshot: JevSnapshot, text?: string): Promise<void>;
  close(): Promise<void>;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const OBSERVE_RETRY_ATTEMPTS = 60;
const OBSERVE_RETRY_DELAY_MS = 50;

/** CDP 在导航/切文档期间抛的常见错误：都表示“页面变了”，不是执行失败，应重新观察而不是收工。 */
function isNavigationError(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
  const message = error instanceof Error ? error.message : String(error);
  return /Execution context was destroyed|Cannot find context|Cannot find default execution context|Inspected target navigated|Target closed|Session closed|Page closed|Frame was detached|No target with given id/i.test(`${message} ${code}`);
}

export class JevPageDriver implements JevDriver {
  private afterInput?: JevAction;
  private readonly cdp: CDPSession;
  private closed = false;

  constructor(private readonly page: Page, cdp: CDPSession) {
    this.cdp = cdp;
  }

  static async connect(page: Page): Promise<JevPageDriver> {
    const cdp = await page.context().newCDPSession(page);
    return new JevPageDriver(page, cdp);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.cdp.detach().catch(() => {});
  }

  private async send(method: string, params: Record<string, unknown>): Promise<unknown> {
    try {
      return await this.cdp.send(method as never, params as never);
    } catch (error) {
      if (isNavigationError(error)) throw new StalePageError("Document changed during evaluation");
      throw error;
    }
  }

  private async evaluate(expression: string, awaitPromise = false): Promise<unknown> {
    const response = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      ...(awaitPromise ? { awaitPromise: true } : {}),
    }) as { exceptionDetails?: unknown; result?: { value?: unknown } };
    if (response?.exceptionDetails) throw new StalePageError("Document changed during evaluation");
    return response?.result?.value;
  }

  private async settleAfterInput(action: JevAction): Promise<void> {
    const expression = `(action => new Promise(resolve => {
      const field=window.__jevFast?.nodes.get(action.node);
      const autocomplete=action.kind==='fill' && field?.getAttribute('role')==='combobox';
      let frames=0, stopped=false;
      const finish=()=>{stopped=true;resolve()};
      setTimeout(finish,autocomplete ? 200 : 50);
      const ready=()=>{
        if (stopped) return;
        const ids=(field?.getAttribute('aria-controls')||field?.getAttribute('aria-owns')||'')
          .split(/\\s+/).filter(Boolean);
        const roots=ids.length ? ids.map(id=>document.getElementById(id)).filter(Boolean) : [document];
        const options=roots.flatMap(root=>[...root.querySelectorAll('[role="option"]')]);
        if (++frames>=2 && (!autocomplete || options.some(e=>{
          const r=e.getBoundingClientRect();
          return r.width && r.height && r.bottom>0 && r.top<innerHeight &&
            e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true});
        }))) finish();
        else requestAnimationFrame(ready);
      };
      requestAnimationFrame(ready);
    }))(${JSON.stringify(action)})`;
    try {
      await this.evaluate(expression, true);
    } catch {
      /* 输入后的导航可能打断等待，继续观察即可 */
    }
  }

  async observe(): Promise<JevSnapshot> {
    if (this.afterInput) {
      const action = this.afterInput;
      this.afterInput = undefined;
      await this.settleAfterInput(action);
    }
    for (let attempt = 0; attempt < OBSERVE_RETRY_ATTEMPTS; attempt += 1) {
      try {
        const info = await this.evaluate(JEV_SNAPSHOT_SCRIPT) as Omit<JevSnapshot, "fingerprint"> | null;
        if (!info) throw new StalePageError("Document is navigating");
        return { ...info, fingerprint: fingerprintSnapshot(info) };
      } catch (error) {
        if (!(error instanceof StalePageError) || attempt === OBSERVE_RETRY_ATTEMPTS - 1) throw error;
        await delay(OBSERVE_RETRY_DELAY_MS);
      }
    }
    throw new StalePageError("Page did not settle");
  }

  async fresh(snapshot: JevSnapshot, action?: JevAction): Promise<boolean> {
    if (action && (action.kind === "click" || action.kind === "select")) {
      const node = action.node;
      if (typeof node !== "number" || !Number.isInteger(node)) return false;
      const current = await this.evaluate(
        `(() => { const c=window.__jevFast; return c ? [c.pageKey(),c.guard(c.nodes.get(${node}))] : null; })()`,
      );
      const expected = [snapshot.page_key, snapshot.guards[String(node)]];
      return JSON.stringify(current) === JSON.stringify(expected);
    }
    const marker = await this.evaluate(`(() => { const state=${JEV_SNAPSHOT_SCRIPT}; return state?.marker ?? null; })()`);
    return JSON.stringify(marker) === JSON.stringify(snapshot.marker);
  }

  async act(action: JevAction, snapshot: JevSnapshot, text?: string): Promise<void> {
    if (!(await this.fresh(snapshot, action))) {
      throw new StalePageError("Page changed since this decision. Observe again.");
    }
    if (action.kind === "wait") {
      await delay(100);
    } else if (action.kind === "scroll") {
      await this.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: 550,
        y: 650,
        deltaX: 0,
        deltaY: action.delta ?? 0,
      });
    } else {
      if (typeof action.node !== "number" || !Number.isInteger(action.node)) {
        throw new JevActionError("Invalid observed node");
      }
      const expression = `(action => {
        const e=window.__jevFast?.nodes.get(action.node);
        if (!e?.isConnected || e.matches(':disabled') || e.closest('[aria-disabled="true"],[inert]') ||
            !e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})) return null;
        if (action.kind==='fill' && (e.readOnly || e.getAttribute('aria-readonly')==='true')) return null;
        const r=e.getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2;
        if (!r.width || !r.height || x<0 || y<0 || x>=innerWidth || y>=innerHeight) return null;
        if (!e.contains(document.elementFromPoint(x,y))) return null;
        if (action.kind==='select') {
          if (e.tagName!=='SELECT' || ![...e.options].some(o=>o.value===action.value &&
              !o.disabled && !o.closest('optgroup[disabled]'))) return null;
          e.value=action.value;
          e.dispatchEvent(new Event('input',{bubbles:true}));
          e.dispatchEvent(new Event('change',{bubbles:true}));
        }
        return {x,y};
      })(${JSON.stringify(action)})`;
      let target: { x: number; y: number } | null;
      try {
        target = await this.evaluate(expression) as { x: number; y: number } | null;
      } catch (error) {
        if (action.kind === "select") {
          throw new JevActionError("Dropdown execution was interrupted; inspect before retrying.", "select_unconfirmed");
        }
        throw error;
      }
      if (!target) {
        if (action.kind === "select") {
          throw new JevActionError("Dropdown execution was not confirmed; inspect before retrying.", "select_unconfirmed");
        }
        throw new StalePageError("Target changed or is covered. Observe again.");
      }
      if (action.kind !== "select") {
        for (const type of ["mousePressed", "mouseReleased"] as const) {
          await this.send("Input.dispatchMouseEvent", {
            type,
            x: target.x,
            y: target.y,
            button: "left",
            clickCount: 1,
          });
        }
        if (action.kind === "fill") {
          if (typeof text !== "string") {
            throw new JevActionError("Text helper returned no valid field value; nothing typed.", "text_missing");
          }
          const modifiers = process.platform === "darwin" ? 4 : 2;
          await this.send("Input.dispatchKeyEvent", {
            type: "keyDown",
            key: "a",
            code: "KeyA",
            modifiers,
            commands: ["selectAll"],
          });
          await this.send("Input.dispatchKeyEvent", {
            type: "keyUp",
            key: "a",
            code: "KeyA",
            modifiers,
          });
          await this.send("Input.insertText", { text });
        }
      }
    }
    this.afterInput = action.kind === "wait" ? undefined : action;
  }
}
