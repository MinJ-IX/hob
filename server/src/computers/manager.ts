// 接到这个账号上的电脑：记录、配对、令牌，以及「某个助手在某台电脑上能不能用、现在在不在」。
// 连接本身在 hub.ts，电脑上跑的那一头是 `hob connect`。
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { join, posix } from "node:path";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import { t } from "../../../shared/i18n.ts";
import { DESKTOP, HOB_SIDE, parseComputerPlace, SYSTEMS, type ComputerPairing, type ComputerPlace, type ComputerView, type HobAddress } from "../../../shared/computers.ts";
import type { Bus } from "../bus.ts";
import type { DesktopToolSession } from "../desktop-tools.ts";
import { assistantFilesDir } from "../config.ts";
import { dataDoc } from "../db.ts";
import { checkSensitivePath } from "../files.ts";
import { trimAgentsFile } from "../workspace.ts";
import { connectCommands } from "./commands.ts";
import { ComputerHub, MAX_MESSAGE, type ComputerLink } from "./hub.ts";
import type { SessionComputers } from "./session-tools.ts";

interface ComputerRecord {
  id: string;
  name: string;
  hostname: string;
  platform: ComputerView["platform"];
  shell?: "powershell";
  tokenHash: string;
  createdAt: string;
  lastSeenAt?: string;
  home?: string;
  assistants?: string[];
}

const PAIRING_MINUTES = 10;
const MAX_COMPUTERS = 20;
/** 不用容易看混的字：0 O 1 I L */
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const TOKEN = /^hobc_([a-z0-9-]+)_[\w-]{20,}$/;

const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const same = (a: string, b: string): boolean => { const [x, y] = [Buffer.from(a), Buffer.from(b)]; return x.length === y.length && timingSafeEqual(x, y); };

/** 用不了这台电脑。message 写给模型看：原因，和接下来能怎么做。 */
export class ComputerError extends Error {}

/** 主机名变成 id：小写字母、数字、连字符，不和已有的、不和 hob 重名 */
export function computerId(hostname: string, taken: ReadonlySet<string>): string {
  const base = hostname.toLowerCase().replace(/\.(local|lan|home)$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 27).replace(/-+$/, "");
  const name = base.length >= 2 && base !== HOB_SIDE ? base : "computer";
  for (let n = 1; ; n++) { const id = n === 1 ? name : `${name}-${n}`; if (!taken.has(id) && id !== DESKTOP) return id; }
}

export class ComputerManager {
  private records: ComputerRecord[];
  private readonly doc;
  /** card 是带着这个码的接入卡 */
  private readonly pairings = new Map<string, { until: number; card?: string }>();
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE, perMessageDeflate: false });
  readonly hub: ComputerHub;
  /** 能用的电脑变了（接入、移除、改名、改了谁能用），开着的会话要换工具说明 */
  onToolsChanged?: () => void;
  /** 用了哪张接入卡上的码、哪台连上来了：对话里的卡跟着变（setup-cards.ts） */
  onPaired?: (card: string, computer: ComputerView) => void;
  onOnline?: (computer: ComputerView) => void;
  /** 开会话时不在、没读到项目说明的那几台：回来了要重开会话 */
  private readonly unread = new Set<string>();

  constructor(private readonly home: string, private readonly bus: Bus, private readonly nameOf: (assistantId: string) => string) {
    this.doc = dataDoc(home, "system/computers.json");
    this.records = this.doc.read<{ computers: ComputerRecord[] }>({ computers: [] }).computers;
    this.hub = new ComputerHub((id, online) => {
      const record = this.records.find((item) => item.id === id);
      if (!record) return;
      record.lastSeenAt = new Date().toISOString();
      const info = this.hub.link(id)?.info, shell = info?.shell === "powershell" ? info.shell : undefined;
      const moved = Boolean(info && (info.home !== record.home || shell !== record.shell));
      if (info) Object.assign(record, { home: info.home, shell });
      this.save();
      // 项目说明补上了，或者家目录、用哪种命令头一次知道（写在提示词里）：开着的会话重开
      if (online && (this.unread.delete(id) || moved)) this.onToolsChanged?.();
      if (online) this.onOnline?.(this.view(id)!);
    });
  }

  private save(): void {
    this.doc.write({ computers: this.records });
    this.bus.emit({ type: "computers" });
  }

  list(): ComputerView[] {
    return this.records.map(({ tokenHash: _, ...record }) => {
      const info = this.hub.link(record.id)?.info;
      return { ...record, online: !!info, ...(info ? { user: info.user, version: info.version, ...(info.folders ? { folders: info.folders } : {}) } : {}) };
    });
  }

  private view(id: string): ComputerView | undefined { return this.list().find((item) => item.id === id); }

  /** 这个助手能用的那几台 */
  usable(assistantId: string): ComputerView[] {
    return this.list().filter(({ assistants }) => !assistants || assistants.includes(assistantId));
  }

  // ---------- 接入 ----------

  startPairing(
    address: string,
    { now = Date.now(), minutes = PAIRING_MINUTES, card, addresses }: { now?: number; minutes?: number; card?: string; addresses?: HobAddress[] } = {},
  ): ComputerPairing {
    if (this.records.length >= MAX_COMPUTERS) throw new Error(t("最多接入 {max} 台电脑，请先移除不再使用的电脑。", { max: MAX_COMPUTERS }));
    for (const [key, { until }] of this.pairings) if (until <= now) this.pairings.delete(key);
    // 一张卡上只有最新的那条命令能用
    if (card) this.cancelPairing(card);
    const code = Array.from(randomBytes(8), (byte) => CODE_CHARS[byte % CODE_CHARS.length]).join("").replace(/^(.{4})/, "$1-");
    const until = now + minutes * 60_000;
    this.pairings.set(hash(code), { until, ...(card ? { card } : {}) });
    return {
      code,
      expiresAt: new Date(until).toISOString(),
      address,
      addresses: addresses ?? [{ url: address, kind: "public" }],
      ...connectCommands(address, code),
    };
  }

  /** 卡取消了，上面的命令跟着作废 */
  cancelPairing(card: string): void {
    for (const [key, pairing] of this.pairings) if (pairing.card === card) this.pairings.delete(key);
  }

  /** 配对码只能用一次；不对或过期返回 undefined */
  pair(input: { code?: unknown; hostname?: unknown; platform?: unknown }, now = Date.now()): { id: string; token: string } | undefined {
    const key = hash(String(input.code ?? "").trim().toUpperCase());
    const pairing = this.pairings.get(key);
    if (!pairing || pairing.until <= now || typeof input.platform !== "string" || !Object.hasOwn(SYSTEMS, input.platform)) return undefined;
    this.pairings.delete(key);
    const hostname = String(input.hostname ?? "").replace(/[\p{C}]/gu, "").trim().slice(0, 100) || "computer";
    const id = computerId(hostname, new Set(this.records.map((record) => record.id)));
    const token = `hobc_${id}_${randomBytes(32).toString("base64url")}`;
    this.records.push({ id, name: hostname.replace(/\.(local|lan|home)$/, ""), hostname, platform: input.platform as ComputerRecord["platform"], tokenHash: hash(token), createdAt: new Date(now).toISOString() });
    this.save();
    this.onToolsChanged?.();
    if (pairing.card) this.onPaired?.(pairing.card, this.view(id)!);
    return { id, token };
  }

  update(id: string, patch: { name?: unknown; assistants?: unknown }): ComputerView | undefined {
    const record = this.records.find((item) => item.id === id);
    if (!record) return undefined;
    if (patch.name !== undefined) {
      const name = typeof patch.name === "string" ? patch.name.trim() : "";
      if (!name || name.length > 40) throw new Error(t("名称须为 1–40 字。"));
      record.name = name;
    }
    if (patch.assistants === null) delete record.assistants;
    else if (patch.assistants !== undefined) {
      if (!Array.isArray(patch.assistants) || !patch.assistants.every((item) => typeof item === "string")) throw new Error(t("请选择允许使用的助手。"));
      record.assistants = [...new Set(patch.assistants as string[])];
    }
    this.save();
    this.onToolsChanged?.();
    return this.view(id);
  }

  remove(id: string): boolean {
    const at = this.records.findIndex((item) => item.id === id);
    if (at < 0) return false;
    this.records.splice(at, 1);
    this.hub.drop(id, "这台电脑已从 Hob 移除");
    this.save();
    this.onToolsChanged?.();
    return true;
  }

  /** 电脑连上来。令牌不对就回 401，那一头看到会退出，不再重连。 */
  handle(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on("error", () => undefined);
    const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1]?.trim() ?? "";
    const record = this.records.find((item) => item.id === TOKEN.exec(token)?.[1]);
    if (!record || !same(record.tokenHash, hash(token))) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const resume = req.headers["x-hob-resume"];
    this.wss.handleUpgrade(req, socket, head, (ws) => this.hub.attach(record.id, ws, typeof resume === "string" ? resume : undefined));
  }

  close(): void {
    this.hub.close();
    this.wss.close();
  }

  // ---------- 使用 ----------

  /** 拿到连接；这个助手不能用、不在线都抛 ComputerError */
  use(assistantId: string, id: string, log = false): ComputerLink {
    if (id === DESKTOP) throw new ComputerError("desktop:/ 在这里用不了：没有开启云桌面，或者这个参数只认 Hob 这边和电脑上的路径。");
    const record = this.records.find((item) => item.id === id);
    const usable = this.usable(assistantId);
    if (!record || !usable.some((item) => item.id === id)) {
      const others = usable.length ? `你能用的电脑：${usable.map((item) => item.id).join("、")}。` : "用户现在没有给你用的电脑，可以在「设置 → 电脑」里接入。";
      throw new ComputerError(record ? `用户没有允许你使用电脑 ${id}。${others}` : `没有接入叫 ${id} 的电脑。${others}`);
    }
    const link = this.hub.link(id, log ? this.nameOf(assistantId) : undefined);
    if (!link) throw new ComputerError(`电脑 ${id} 现在离线${record.lastSeenAt ? `（最后在线 ${record.lastSeenAt}）` : ""}，没有执行。它可能关机、睡眠或断网了，需要用户让它恢复连接；不要换到别的地方执行同一件事，除非用户同意。`);
    return link;
  }

  /**
   * 用户新建助手、群、话题时填的工作目录，或者任务的 cwd：写的是电脑上的目录就去那边看一眼在不在。
   * 不是电脑上的不管，照旧由 validateWorkspaceCwd 查。assistantId 不写就只看电脑，不看谁能用（用户自己在绑定）。
   */
  async checkCwd(raw: unknown, assistantId?: string): Promise<void> {
    const place = typeof raw === "string" ? parseComputerPlace(raw.trim()) : undefined;
    if (!place) return;
    const { computer: id, path } = place;
    if (id === DESKTOP) throw new ComputerError(t("云桌面不能用作工作目录，也不能放应用和检查脚本：那边长期运行的程序请用 desktop_app，工作目录写 Hob 这边或电脑上的目录。"));
    if (!assistantId && !this.records.some((item) => item.id === id)) throw new ComputerError(t("没有接入名为 {id} 的电脑。", { id }));
    const link = assistantId ? this.use(assistantId, id) : this.hub.link(id);
    if (!link) throw new ComputerError(t("电脑 {id} 当前离线，无法确认目录是否存在，请在恢复连接后重试。", { id }));
    const { kind } = await link.stat(path);
    if (kind === "none") throw new ComputerError(t("电脑 {id} 上没有这个目录：{path}", { id, path }));
    if (kind !== "dir") throw new ComputerError(t("电脑 {id} 上的 {path} 不是文件夹。", { id, path }));
  }

  /** 绑定到电脑上的新助手自动加进那台电脑允许的名单：用户选了绑定就是允许。 */
  allow(cwd: string | undefined, assistantId: string): void {
    const record = this.records.find((item) => item.id === (cwd && parseComputerPlace(cwd)?.computer));
    if (!record?.assistants || record.assistants.includes(assistantId)) return;
    record.assistants.push(assistantId);
    this.save();
  }

  /** 开会话时给命令和文件工具用；没有能用的电脑、没绑定、也没有云桌面就没有。 */
  session(assistantId: string, hobRoots: () => string[], bound?: ComputerPlace, screen?: Pick<DesktopToolSession, "computer" | "execAllowed">): SessionComputers | undefined {
    const list = this.usable(assistantId);
    // 关了「执行命令」就不能碰云桌面：那里的文件里有浏览器的登录数据，改了启动脚本也等于能执行
    const desktop = screen?.execAllowed() ? screen : undefined;
    if (!list.length && !bound && !desktop) return undefined;
    const use = (id: string) => id === DESKTOP && desktop ? desktop.computer() : this.use(assistantId, id, true);
    return { list, use, hobRoots, ...(bound ? { bound } : {}), ...(desktop ? { desktop: true } : {}) };
  }

  /** 绑定的目录里的 AGENTS.md（没有就 CLAUDE.md）。电脑不在就先没有，等它回来再读。 */
  async agentsFiles(assistantId: string, { computer, path }: ComputerPlace): Promise<{ path: string; content: string }[]> {
    try {
      const link = this.use(assistantId, computer);
      for (const name of ["AGENTS.md", "CLAUDE.md"]) {
        const file = posix.join(path, name);
        if ((await link.stat(file)).kind !== "file") continue;
        const raw = (await link.readFile(file, 1024 * 1024)).toString("utf8");
        if (raw.trim()) return [{ path: file, content: trimAgentsFile(raw, file) }];
      }
    } catch { this.unread.add(computer); }
    return [];
  }

  /**
   * 从那台电脑取一个文件，返回 Hob 这边的路径。密钥这类文件不取。
   * 放在附件目录：那里只有 Hob 能写；助手的工作目录里可能有用户程序放的符号链接，Hob 不往里写。
   */
  async fetch(assistantId: string, { computer, path }: ComputerPlace, link?: ComputerLink): Promise<string> {
    const denied = checkSensitivePath(path);
    if (denied) throw new ComputerError(`${denied}：${computer}:${path}`);
    const data = await (link ?? this.use(assistantId, computer, true)).readFile(path);
    const dir = join(assistantFilesDir(this.home, assistantId, "computers"), randomUUID().slice(0, 8));
    await mkdir(dir, { recursive: true });
    const to = join(dir, posix.basename(path));
    await writeFile(to, data);
    return to;
  }
}
