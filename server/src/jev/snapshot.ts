// 页面快照与执行：从 jev-ultrafast 的 snapshot.js / browser.py 移植为 TypeScript，
// 用 Playwright 当前页 + CDP 会话工作，不新增 Python 依赖，也不改上游 playwright-cli / desktop-browser-* 文件。
// v2：全页收集（含视口外）、穿透 open shadowRoot 与同源 iframe、遮挡/禁用预标记、
// 滚动不参与 page_key/marker/fingerprint、TS 侧排序截断、事件驱动 settle、滚动与遮挡预检。
import { createHash } from "node:crypto";
import type { CDPSession, Page } from "playwright-core";

export class StalePageError extends Error {}

export type JevActionErrorCode =
  | "select_unconfirmed"
  | "invalid_action"
  | "text_missing"
  | "covered"
  | "disabled"
  | "hidden"
  | "not_found";

export class JevActionError extends Error {
  constructor(message: string, readonly code: JevActionErrorCode = "invalid_action") {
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
  /** 中心点是否在当前视口内（视口外标记 »，执行时会自动滚入）。 */
  in_viewport?: boolean;
  /** 观察时中心点命中测试是否被其它元素遮挡（标记 ⊘）。 */
  covered?: boolean;
  /** 是否处于 disabled / aria-disabled 状态（标记 ⊗）。 */
  disabled?: boolean;
  rect?: { x: number; y: number; w: number; h: number };
}

export interface JevSnapshot {
  url: string;
  title: string;
  w: number;
  h: number;
  text: string;
  scroll: { x?: number; y: number; height: number };
  actions: JevAction[];
  marker: unknown;
  page_key: unknown;
  guards: Record<string, unknown>;
  omitted_actions: number;
  fingerprint: string;
  stats?: {
    total: number;
    offscreen: number;
    covered: number;
    disabled: number;
  };
  /** 全页（未截断、去滚动/几何）语义内容哈希，用于独立于 actions 截断的页面变化判定。 */
  content_hash?: string;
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
  const digest = s => {
    s=String(s);
    let h1=5381, h2=52711;
    for (let i=0;i<s.length;i++) { const c=s.charCodeAt(i); h1=((h1<<5)+h1+c)|0; h2=((h2<<5)+h2^c)|0; }
    return s.length+':'+(h1>>>0).toString(36)+(h2>>>0).toString(36);
  };
  const composedContains = (ancestor, node) => {
    let n=node;
    let guard=0;
    while (n && guard++<64) {
      if (n===ancestor) return true;
      if (ancestor && ancestor.nodeType===1 && ancestor.contains && ancestor.contains(n)) return true;
      const root=n.getRootNode && n.getRootNode();
      if (root && root.host) { n=root.host; continue; }
      n = n.parentNode || null;
    }
    return false;
  };
  const composedClosest = (e, sel) => {
    for (let n=e; n; ) {
      if (n.nodeType===1 && n.matches && n.matches(sel)) return n;
      const root=n.getRootNode && n.getRootNode();
      if (root && root.host) { n=root.host; continue; }
      n = n.parentElement || (n.ownerDocument && n.ownerDocument.defaultView && n.ownerDocument.defaultView.frameElement) || null;
    }
    return null;
  };
  const visible = e => !composedClosest(e,'[aria-hidden="true"],[inert]') &&
    e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true});
  const name = (e,seen=new Set()) => {
    if (!e || seen.has(e)) return '';
    seen.add(e);
    const root=e.getRootNode && e.getRootNode();
    const byId=id => (root && root.getElementById ? root.getElementById(id) : document.getElementById(id));
    const referenced=(e.getAttribute('aria-labelledby')||'').split(/\s+/)
      .map(id=>name(byId(id),seen)).filter(Boolean).join(' ');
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
  // 同源 iframe 坐标换算到顶层视口
  const frameOffset = e => {
    let dx=0, dy=0, w=e.ownerDocument && e.ownerDocument.defaultView;
    let guard=0;
    while (w && w.frameElement && guard++<10) {
      const f=w.frameElement, fr=f.getBoundingClientRect(), cs=getComputedStyle(f);
      dx += fr.x + f.clientLeft + (parseFloat(cs.paddingLeft)||0);
      dy += fr.y + f.clientTop + (parseFloat(cs.paddingTop)||0);
      w = w.parent;
    }
    return {dx,dy};
  };
  const topRect = e => {
    const r=e.getBoundingClientRect(), o=frameOffset(e);
    return {x:r.x+o.dx,y:r.y+o.dy,w:r.width,h:r.height};
  };
  const topCenter = e => {
    const r=e.getBoundingClientRect(), o=frameOffset(e);
    return {x:r.x+r.width/2+o.dx, y:r.y+r.height/2+o.dy};
  };
  const deepHit = (doc, x, y, depth=0) => {
    if (!doc || depth>8) return null;
    let hit=null;
    try { hit=doc.elementFromPoint(x,y); } catch { return null; }
    let guard=0;
    while (hit && guard++<12) {
      if (hit.shadowRoot) {
        let inner=null;
        try { inner=hit.shadowRoot.elementFromPoint(x,y); } catch {}
        if (inner && inner!==hit) { hit=inner; continue; }
      }
      if (hit.tagName==='IFRAME' || hit.tagName==='FRAME') {
        let cd=null;
        try { cd=hit.contentDocument; } catch {}
        if (cd) {
          const fr=hit.getBoundingClientRect(), cs=getComputedStyle(hit);
          const lx=x-(fr.x+hit.clientLeft+(parseFloat(cs.paddingLeft)||0));
          const ly=y-(fr.y+hit.clientTop+(parseFloat(cs.paddingTop)||0));
          const inner=deepHit(cd,lx,ly,depth+1);
          if (inner) { hit=inner; continue; }
        }
      }
      break;
    }
    return hit;
  };
  const hitTarget = (e, pt) => {
    const hit=deepHit(document, pt.x, pt.y);
    if (!hit) return {hit:null, covered:true};
    const ok = hit===e || composedContains(e, hit) || composedContains(hit, e) ||
      !!(e.labels && [...e.labels].some(l=>l===hit || composedContains(l, hit) || composedContains(hit, l)));
    return {hit, covered:!ok};
  };

  // 收集所有可达作用域：document、open shadowRoot（递归嵌套）、同源 iframe document
  const scopes=[];
  const visitScope = (scope, depth=0) => {
    if (!scope || depth>8 || scopes.includes(scope)) return;
    scopes.push(scope);
    let all=[];
    try { all=[...scope.querySelectorAll('*')]; } catch { return; }
    for (const el of all) {
      if (el.shadowRoot) visitScope(el.shadowRoot, depth+1);
      if (el.tagName==='IFRAME' || el.tagName==='FRAME') {
        let cd=null;
        try { cd=el.contentDocument; } catch {}
        if (cd) visitScope(cd, depth+1);
      }
    }
  };
  visitScope(document);

  cache.pageKey=()=>{
    const fields=[];
    for (const scope of scopes) {
      let els=[];
      try { els=[...scope.querySelectorAll('input,textarea,select')]; } catch {}
      for (const e of els) if (safe(e))
        fields.push([identity(e),e.value,e.checked,e.selectedIndex,e.disabled,e.readOnly]);
    }
    return [performance.timeOrigin,location.href,innerWidth,innerHeight,fields];
  };
  cache.guard=e=>{
    if (!e?.isConnected || !visible(e)) return null;
    const parentCtx=e.parentElement ||
      (e.parentNode && (e.parentNode.host || (e.parentNode.nodeType===1 ? e.parentNode : null))) || null;
    const scope=composedClosest(e,'form,dialog,[role="dialog"],article,li,tr,[role="row"]') || parentCtx;
    return [identity(e),role(e),name(e),e.value??null,e.checked??null,e.selectedIndex??null,
      e.readOnly??null,e.matches(':disabled'),e.getAttribute('aria-disabled'),
      e.getAttribute('aria-expanded'),e.getAttribute('aria-checked'),e.getAttribute('aria-selected'),
      e.getAttribute('href'),digest(scope?.innerText?.slice(0,6000)||'')];
  };

  const actions=[];
  for (const scope of scopes) {
    let list=[];
    try { list=[...scope.querySelectorAll(selector)]; } catch { continue; }
    for (const e of list) {
      if (!safe(e) || !visible(e)) continue;
      const rname=role(e);
      if (!rname) continue;
      if (rname==='gridcell' && e.querySelector('button,[role="button"]')) continue;
      const rect=topRect(e);
      if (rect.w<=0 || rect.h<=0) continue;
      const center=topCenter(e);
      const in_viewport = center.x>=0 && center.y>=0 && center.x<innerWidth && center.y<innerHeight;
      const disabled = e.matches(':disabled') || !!composedClosest(e,'[aria-disabled="true"]');
      let covered=false;
      if (!disabled && in_viewport) covered=hitTarget(e, center).covered;
      const base={node:identity(e),role:rname,label:name(e)||rname,
        rect, in_viewport, covered, disabled};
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
  }

  // 全页可见文本（含 shadow DOM 与同源 iframe，不限视口），上限约 12000 字符
  const words=[]; let length=0;
  for (const scope of scopes) {
    if (length>=12000) break;
    let walker;
    try { walker=document.createTreeWalker(scope,NodeFilter.SHOW_TEXT); } catch { continue; }
    let node;
    while ((node=walker.nextNode()) && length<12000) {
      const value=node.textContent.trim();
      let parent=node.parentElement || (node.parentNode && node.parentNode.host) || null;
      if (!value || !parent) continue;
      if (composedClosest(parent,'script,style,noscript,template')) continue;
      let check=parent;
      while (check.parentElement && getComputedStyle(check).display==='contents') check=check.parentElement;
      if (!visible(check)) continue;
      words.push(value); length+=value.length+1;
    }
  }
  const text=words.join('\n').slice(0,12000), height=document.documentElement.scrollHeight;
  const page_key=cache.pageKey();
  // 比较语义和身份：几何、视口、遮挡、滚动位置都不参与 page_key/marker/fingerprint。
  const semantics=actions.map(({rect,id,in_viewport,covered,...action})=>action);
  const fullHash=digest(JSON.stringify([location.href,text,semantics]));
  const marker=[performance.timeOrigin,location.href,innerWidth,innerHeight,
    document.title,digest(text),semantics.length,fullHash,digest(JSON.stringify(page_key[page_key.length-1]))];
  const stats={total:actions.length,
    offscreen:actions.filter(a=>a.in_viewport===false).length,
    covered:actions.filter(a=>a.covered===true).length,
    disabled:actions.filter(a=>a.disabled===true).length};
  // JS 侧先按与 TS 一致的规则排序截到 ~300，避免大页面全量传输；TS 侧再截到 150。
  const primaryRoles=['button','textbox','searchbox','combobox','checkbox','radio','switch','spinbutton','select'];
  const rankScore=a=>{
    let s=0; const actionable=!a.disabled && !a.covered;
    if (actionable) s+=1000;
    if (!a.disabled) s+=200;
    if (!a.covered) s+=100;
    if (primaryRoles.includes(a.role)) s+=50;
    if (a.in_viewport!==false) s+=1;
    return s;
  };
  let returnedActions=actions;
  if (actions.length>300) {
    returnedActions=actions.map((a,i)=>({a,i,s:rankScore(a)}))
      .sort((x,y)=>y.s-x.s || x.i-y.i).slice(0,300).sort((x,y)=>x.i-y.i).map(x=>x.a);
  }
  // 只为实际返回（截断后）的动作生成 guard，避免大页面为全量动作做昂贵计算。
  const guards={};
  for (const a of returnedActions) if (!(a.node in guards)) guards[a.node]=cache.guard(cache.nodes.get(a.node));
  return {url:location.href,title:document.title,w:innerWidth,h:innerHeight,text,
    scroll:{x:scrollX,y:scrollY,height},actions:returnedActions,marker,page_key,guards,
    omitted_actions:Math.max(0,actions.length-returnedActions.length),stats,content_hash:fullHash};
})()`;

/** 指纹：基于全页（未截断、去滚动/几何）的 content_hash；无 content_hash 时退回旧算法。 */
export function fingerprintSnapshot(state: Pick<JevSnapshot, "url" | "text" | "actions"> & { content_hash?: string }): string {
  if (state.content_hash) {
    return createHash("sha256").update(JSON.stringify({ url: state.url, content_hash: state.content_hash })).digest("hex");
  }
  const actions = state.actions
    .filter((action) => action.node !== undefined && action.kind !== "scroll" && action.kind !== "wait")
    .map(({ rect: _rect, id: _id, in_viewport: _iv, covered: _c, ...rest }) => rest);
  const content = { url: state.url, text: state.text, actions };
  return createHash("sha256").update(JSON.stringify(content)).digest("hex");
}

export const JEV_MAX_ACTIONS = 150;

const PRIMARY_ROLES = new Set([
  "button", "textbox", "searchbox", "combobox", "checkbox", "radio",
  "switch", "spinbutton", "select",
]);

/** 排序打分：可操作 > disabled/covered；交互控件 > 次要角色；是否在视口内放最后一项。 */
export function actionRankScore(action: JevAction): number {
  let score = 0;
  const actionable = !action.disabled && !action.covered;
  if (actionable) score += 1000;
  if (!action.disabled) score += 200;
  if (!action.covered) score += 100;
  if (action.role && PRIMARY_ROLES.has(action.role)) score += 50;
  if (action.in_viewport !== false) score += 1;
  return score;
}

/** 按 usefulness 排序截断，再按原文档顺序输出；返回保留的动作和省略数量。 */
export function truncateActions(
  actions: JevAction[],
  limit = JEV_MAX_ACTIONS,
): { actions: JevAction[]; omitted: number } {
  if (actions.length <= limit) return { actions, omitted: 0 };
  const ranked = actions
    .map((action, index) => ({ action, index, score: actionRankScore(action) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .sort((a, b) => a.index - b.index);
  return { actions: ranked.map((item) => item.action), omitted: actions.length - ranked.length };
}

export interface JevDriver {
  observe(): Promise<JevSnapshot>;
  fresh(snapshot: JevSnapshot, action?: JevAction): Promise<boolean>;
  act(action: JevAction, snapshot: JevSnapshot, text?: string): Promise<void>;
  close(): Promise<void>;
  /** 自上次调用以来是否切换到过新打开的标签页。 */
  consumeNewTab?(): boolean;
  /** 点击后无变化时短暂等待新标签页出现并接管，超时返回 false。 */
  waitForNewPage?(timeoutMs: number): Promise<boolean>;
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
  private cdp: CDPSession;
  private page: Page;
  private closed = false;
  private readonly context: ReturnType<Page["context"]> | undefined;
  private readonly onPage: (page: Page) => void;
  private pendingPages: Page[] = [];
  private readonly knownPages = new Set<Page>();
  private newTabSwitched = false;

  constructor(page: Page, cdp: CDPSession) {
    this.page = page;
    this.cdp = cdp;
    const context = (page as { context?: () => ReturnType<Page["context"]> }).context?.();
    this.context = context;
    this.knownPages.add(page);
    try {
      for (const existing of context?.pages?.() ?? []) this.knownPages.add(existing);
    } catch {
      /* ignore */
    }
    this.onPage = (next: Page) => {
      if (this.closed || next === this.page) return;
      this.knownPages.add(next);
      if (!this.pendingPages.includes(next)) this.pendingPages.push(next);
    };
    context?.on("page", this.onPage);
  }

  static async connect(page: Page): Promise<JevPageDriver> {
    const cdp = await page.context().newCDPSession(page);
    return new JevPageDriver(page, cdp);
  }

  consumeNewTab(): boolean {
    const switched = this.newTabSwitched;
    this.newTabSwitched = false;
    return switched;
  }

  private pageClosed(page: Page): boolean {
    const maybeClosed = (page as { isClosed?: () => boolean }).isClosed;
    if (typeof maybeClosed !== "function") return false;
    try {
      return page.isClosed();
    } catch {
      return true;
    }
  }

  /** 事件可能漏掉：用 context.pages() 兜底补记构造之后新出现的页面。 */
  private collectPendingPages(): void {
    if (!this.context || typeof this.context.pages !== "function") return;
    let pages: Page[];
    try {
      pages = this.context.pages();
    } catch {
      return;
    }
    for (const page of pages) {
      if (page === this.page) continue;
      if (this.knownPages.has(page)) continue;
      this.knownPages.add(page);
      if (!this.pendingPages.includes(page)) this.pendingPages.push(page);
    }
  }

  /** 接管 target=_blank 等新开的标签页：从后往前挑第一个活页，先建新 CDP 成功再切，旧页保留不关。 */
  private async adoptPendingPage(): Promise<boolean> {
    this.collectPendingPages();
    while (this.pendingPages.length) {
      const candidate = this.pendingPages.pop() as Page;
      if (candidate === this.page || this.pageClosed(candidate)) continue;
      let nextCdp: CDPSession;
      try {
        nextCdp = await candidate.context().newCDPSession(candidate);
      } catch {
        // 新页绑定失败时保留旧页会话，继续尝试更早的新页。
        continue;
      }
      const previous = this.cdp;
      this.page = candidate;
      this.cdp = nextCdp;
      this.newTabSwitched = true;
      this.pendingPages = [];
      await previous.detach().catch(() => {});
      return true;
    }
    this.pendingPages = [];
    return false;
  }

  async waitForNewPage(timeoutMs: number): Promise<boolean> {
    if (this.closed) return false;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (true) {
      this.collectPendingPages();
      if (this.pendingPages.some((page) => page !== this.page && !this.pageClosed(page))) {
        if (await this.adoptPendingPage()) return true;
      }
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await delay(Math.min(50, left));
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.context?.off("page", this.onPage);
    } catch {
      /* ignore */
    }
    this.pendingPages = [];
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

  /** 事件驱动 settle：等 readyState、DOM（含同源 iframe/shadowRoot）quiet 80ms；cap 800ms，导航 cap 3000ms。 */
  private async settleAfterInput(action: JevAction): Promise<void> {
    const expression = `(action => new Promise(resolve => {
      const p = window.__jevProbe ||= {last: performance.now(), n: 0, roots: new WeakSet()};
      const mark = () => { p.last = performance.now(); p.n++; };
      const observe = root => {
        if (!root || p.roots.has(root)) return;
        p.roots.add(root);
        try {
          new MutationObserver(mark).observe(root, {subtree:true, childList:true, attributes:true, characterData:true});
        } catch {}
      };
      const scan = doc => {
        if (!doc) return;
        observe(doc);
        let els;
        try { els = doc.querySelectorAll('*'); } catch { return; }
        for (const el of els) {
          if (el.shadowRoot) observe(el.shadowRoot);
          if (el.tagName==='IFRAME' || el.tagName==='FRAME') {
            try { if (el.contentDocument) scan(el.contentDocument); } catch {}
          }
        }
      };
      const started = performance.now();
      let cap = 800;
      p.last = performance.now();
      const tick = () => {
        const now = performance.now();
        try {
          scan(document);
          if (document.readyState === 'loading') cap = Math.max(cap, 3000);
          const ready = document.readyState !== 'loading';
          const quiet = now - p.last >= 80;
          if (ready && quiet && now - started >= 40) { resolve(); return; }
        } catch {}
        if (now - started >= cap) { resolve(); return; }
        setTimeout(tick, 20);
      };
      setTimeout(tick, 0);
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
    await this.adoptPendingPage();
    if (this.pageClosed(this.page)) {
      throw new Error("Current page was closed and no live tab is available to take over.");
    }
    for (let attempt = 0; attempt < OBSERVE_RETRY_ATTEMPTS; attempt += 1) {
      try {
        const info = await this.evaluate(JEV_SNAPSHOT_SCRIPT) as Omit<JevSnapshot, "fingerprint" | "actions"> & { actions: JevAction[] } | null;
        if (!info) throw new StalePageError("Document is navigating");
        const rawActions = info.actions ?? [];
        const stats = info.stats ?? {
          total: rawActions.filter((a) => a.node !== undefined).length,
          offscreen: rawActions.filter((a) => a.node !== undefined && a.in_viewport === false).length,
          covered: rawActions.filter((a) => a.node !== undefined && a.covered === true).length,
          disabled: rawActions.filter((a) => a.node !== undefined && a.disabled === true).length,
        };
        const { actions: kept, omitted } = truncateActions(rawActions, JEV_MAX_ACTIONS);
        const actions = kept.map((action, index) => ({ ...action, id: `e${index + 1}` }));
        const scroll = info.scroll ?? { x: 0, y: 0, height: info.h };
        const step = Math.max(300, Math.round((info.h || 600) * 0.85));
        if ((scroll.y ?? 0) + (info.h || 0) < (scroll.height ?? 0) - 2) {
          actions.push({ id: "scroll_down", kind: "scroll", label: "Scroll down", delta: step });
        }
        if ((scroll.y ?? 0) > 0) {
          actions.push({ id: "scroll_up", kind: "scroll", label: "Scroll up", delta: -step });
        }
        actions.push({ id: "wait", kind: "wait", label: "Wait for the page to update" });
        const snapshot = {
          ...info,
          scroll,
          actions,
          omitted_actions: Math.max(omitted + (info.omitted_actions ?? 0), stats.total - kept.length),
          stats,
        } as Omit<JevSnapshot, "fingerprint">;
        return { ...snapshot, fingerprint: fingerprintSnapshot(snapshot) };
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

  private async resolveTarget(action: JevAction): Promise<{ x: number; y: number }> {
    const expression = `(async (action) => {
      const c=window.__jevFast;
      const e=c?.nodes.get(action.node);
      if (!e || !e.isConnected) return {error:'not_found', message:'Target is no longer in the page'};
      const composedClosest=(n,sel)=>{
        for (let x=n; x; ) {
          if (x.nodeType===1 && x.matches && x.matches(sel)) return x;
          const root=x.getRootNode && x.getRootNode();
          if (root && root.host) { x=root.host; continue; }
          x = x.parentElement || (x.ownerDocument && x.ownerDocument.defaultView && x.ownerDocument.defaultView.frameElement) || null;
        }
        return null;
      };
      if (e.matches(':disabled') || composedClosest(e,'[aria-disabled="true"],[inert]'))
        return {error:'disabled', message:'Target is disabled'};
      if (!e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}))
        return {error:'hidden', message:'Target is hidden'};
      if (action.kind==='fill' && (e.readOnly || e.getAttribute('aria-readonly')==='true'))
        return {error:'disabled', message:'Target is read-only'};
      if (action.kind==='select' && e.tagName!=='SELECT')
        return {error:'not_found', message:'Target is not a select element'};
      if (action.kind==='select' && ![...e.options].some(o=>o.value===action.value &&
          !o.disabled && !o.closest('optgroup[disabled]')))
        return {error:'not_found', message:'Dropdown option is no longer available'};
      const frameOffset=()=>{
        let dx=0, dy=0, w=e.ownerDocument && e.ownerDocument.defaultView, guard=0;
        while (w && w.frameElement && guard++<10) {
          const f=w.frameElement, fr=f.getBoundingClientRect(), cs=getComputedStyle(f);
          dx += fr.x + f.clientLeft + (parseFloat(cs.paddingLeft)||0);
          dy += fr.y + f.clientTop + (parseFloat(cs.paddingTop)||0);
          w = w.parent;
        }
        return {dx,dy};
      };
      const topPoint=()=>{
        const r=e.getBoundingClientRect(), o=frameOffset();
        return {x:r.x+r.width/2+o.dx, y:r.y+r.height/2+o.dy};
      };
      const deepHit=(doc,x,y,depth=0)=>{
        if (!doc || depth>8) return null;
        let hit=null;
        try { hit=doc.elementFromPoint(x,y); } catch { return null; }
        let guard=0;
        while (hit && guard++<12) {
          if (hit.shadowRoot) {
            let inner=null;
            try { inner=hit.shadowRoot.elementFromPoint(x,y); } catch {}
            if (inner && inner!==hit) { hit=inner; continue; }
          }
          if (hit.tagName==='IFRAME' || hit.tagName==='FRAME') {
            let cd=null;
            try { cd=hit.contentDocument; } catch {}
            if (cd) {
              const fr=hit.getBoundingClientRect(), cs=getComputedStyle(hit);
              const lx=x-(fr.x+hit.clientLeft+(parseFloat(cs.paddingLeft)||0));
              const ly=y-(fr.y+hit.clientTop+(parseFloat(cs.paddingTop)||0));
              const inner=deepHit(cd,lx,ly,depth+1);
              if (inner) { hit=inner; continue; }
            }
          }
          break;
        }
        return hit;
      };
      const composedContains=(ancestor,node)=>{
        let n=node, guard=0;
        while (n && guard++<64) {
          if (n===ancestor) return true;
          if (ancestor && ancestor.nodeType===1 && ancestor.contains && ancestor.contains(n)) return true;
          const root=n.getRootNode && n.getRootNode();
          if (root && root.host) { n=root.host; continue; }
          n = n.parentNode || null;
        }
        return false;
      };
      const measure=()=>{
        const pt=topPoint();
        if (pt.x<0 || pt.y<0 || pt.x>=innerWidth || pt.y>=innerHeight)
          return {offscreen:true, pt};
        const hit=deepHit(document, pt.x, pt.y);
        const ok = hit && (hit===e || composedContains(e, hit) || composedContains(hit, e) ||
          !!(e.labels && [...e.labels].some(l=>l===hit || composedContains(l, hit) || composedContains(hit, l))));
        return {offscreen:false, covered:!ok, hit, pt};
      };
      const scrollInto=()=>{
        try { e.scrollIntoView({block:'center', inline:'center', behavior:'instant'}); } catch {}
        let w=e.ownerDocument && e.ownerDocument.defaultView, guard=0;
        while (w && w.frameElement && guard++<10) {
          try { w.frameElement.scrollIntoView({block:'center', inline:'center', behavior:'instant'}); } catch {}
          w = w.parent;
        }
      };
      const frame=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      let state=measure();
      if (state.offscreen || state.covered) {
        scrollInto(); await frame();
        state=measure();
        if (!state.offscreen && state.covered) {
          scrollInto(); await frame();
          state=measure();
        }
      }
      if (state.offscreen)
        return {error:'not_found', message:'Target is outside the viewport even after scrolling'};
      if (state.covered) {
        const h=state.hit;
        let desc='an overlay';
        if (h) {
          const hr=h.getAttribute && h.getAttribute('role');
          const hn=h.getAttribute && h.getAttribute('aria-label');
          const tag=(h.tagName||'element').toLowerCase();
          const txt=(h.innerText||h.textContent||'').trim().replace(/\\s+/g,' ').slice(0,40);
          desc = (hr || tag) + (hn ? ' "'+hn+'"' : (txt ? ' "'+txt+'"' : ''));
        }
        return {error:'covered', message:'Target covered by '+desc};
      }
      if (action.kind==='select') {
        e.value=action.value;
        e.dispatchEvent(new Event('input',{bubbles:true}));
        e.dispatchEvent(new Event('change',{bubbles:true}));
        return {ok:true};
      }
      return {ok:true, x:state.pt.x, y:state.pt.y};
    })(${JSON.stringify(action)})`;
    const result = await this.evaluate(expression, true) as
      | { ok: true; x?: number; y?: number }
      | { error: string; message: string }
      | null;
    if (!result || !("ok" in result)) {
      const error = result && "error" in result ? result.error : "not_found";
      const message = result && "error" in result ? result.message : "Target changed";
      if (action.kind === "select") {
        throw new JevActionError(
          error === "not_found" ? "Dropdown execution was not confirmed; inspect before retrying." : message,
          "select_unconfirmed",
        );
      }
      if (error === "covered") throw new JevActionError(message, "covered");
      if (error === "disabled") throw new JevActionError(message, "disabled");
      if (error === "hidden") throw new JevActionError(message, "hidden");
      throw new StalePageError(message || "Target changed or is covered. Observe again.");
    }
    if (action.kind !== "select" && (typeof result.x !== "number" || typeof result.y !== "number")) {
      throw new StalePageError("Target changed or is covered. Observe again.");
    }
    return { x: result.x ?? 0, y: result.y ?? 0 };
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
        x: Math.round((snapshot.w || 1100) / 2),
        y: Math.round((snapshot.h || 780) / 2),
        deltaX: 0,
        deltaY: action.delta ?? 0,
      });
    } else {
      if (typeof action.node !== "number" || !Number.isInteger(action.node)) {
        throw new JevActionError("Invalid observed node");
      }
      const target = await this.resolveTarget(action);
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
