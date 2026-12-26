// 用户自己的电脑：在电脑上运行 `hob connect`，助手就能在那里执行命令、读写文件。
// 工作目录写成「电脑 id:/绝对路径」，和 Hob 本机的绝对路径放在同一个 cwd 字符串里。

export const SYSTEMS = { linux: "Linux", darwin: "macOS", win32: "Windows" };

export interface ComputerView {
  id: string;
  name: string;
  hostname: string;
  platform: keyof typeof SYSTEMS;
  /** 命令要用 PowerShell 写；没有就是 bash */
  shell?: "powershell";
  /** 以哪个系统用户运行 */
  user?: string;
  /** 那个用户的家目录，最近一次连上时报的 */
  home?: string;
  online: boolean;
  createdAt: string;
  lastSeenAt?: string;
  /** 允许哪些助手使用；没有就是全部 */
  assistants?: string[];
  /** 在电脑上限定了文件工具能用的文件夹；没限定就没有 */
  folders?: string[];
  version?: string;
}

/** GET /api/computers */
export interface ComputersView {
  computers: ComputerView[];
  /** 绑定在 Hob 所在的电脑、那里却没有的文件夹有几个 */
  missingFolders: number;
}

/** POST /api/computers/:id/folders：把那些文件夹里在这台电脑上找得到的改绑过来，数的是文件夹 */
export interface AdoptedFolders { moved: number; left: number }

/** connect 是接入（配对码在里面），install 是接入以后设成自动连接，both 是两件一次做完 */
export interface ConnectCommands { connect: string; install: string; both: string }

/** 从别的设备打开 Hob 的地址。public 到处能打开；tailscale 要在同一个 Tailscale 网络；lan 要在同一个局域网；local 只有 Hob 所在的这台能打开 */
export type HobAddressKind = "public" | "tailscale" | "lan" | "local";
export interface HobAddress { url: string; kind: HobAddressKind }

/** POST /api/computers/pairings：在要接入的电脑上运行的命令，windows 是 PowerShell 的，unix 是 macOS 和 Linux 的 */
export interface ComputerPairing { code: string; expiresAt: string; address: string; addresses: HobAddress[]; unix: ConnectCommands; windows: ConnectCommands }

/** 对话里的接入卡：用户在要接入的电脑上运行命令，连上来以后卡自己变成完成 */
export interface ComputerSetup {
  kind: "computer";
  /** 助手写的称呼；配对以后换成电脑自己的名称 */
  name: string;
  /** 先显示哪种系统的命令 */
  system: "unix" | "windows";
  unix: ConnectCommands;
  windows: ConnectCommands;
  expiresAt: string;
  /** 命令里当前使用的 Hob 地址（老卡片没有） */
  address?: string;
  /** 可选的 Hob 地址列表（老卡片没有） */
  addresses?: HobAddress[];
  /** 配对成功后的电脑 id；有了它还没 joined，就是配好了、还没连上 */
  computer?: string;
  outcome?: "joined" | "cancelled" | "replaced";
}

export interface ComputerPlace { computer: string; path: string }

/** Hob 自己运行的地方，工具参数里用它指回来 */
export const HOB_SIDE = "hob";
/** 云桌面：这个会话当前用的那块屏幕 */
export const DESKTOP = "desktop";
/** 至少两个字，免得和 Windows 的盘符混 */
const PLACE = /^([a-z0-9][a-z0-9-]{1,30}):(\/.*|[A-Za-z]:[\\/].*)$/s;

/** Windows 的 C:\x 在 Hob 这边一律写成 /C:/x，和别的系统一样是以 / 开头的路径；到了那台电脑上再换回去 */
export const slashPath = (path: string): string => (/^[A-Za-z]:[\\/]/.test(path) ? `/${path.replaceAll("\\", "/")}` : path);
/** 给模型和用户看的写法：在 Windows 的命令里能直接用 */
export const shownPath = (path: string): string => path.replace(/^\/(?=[A-Za-z]:(?:\/|$))/, "");

export function parseComputerPlace(value: string): ComputerPlace | undefined {
  const [, computer, path] = PLACE.exec(value) ?? [];
  return computer && path ? { computer, path: slashPath(path) } : undefined;
}

export const computerPlace = (computer: string, path: string): string => `${computer}:${slashPath(path)}`;
