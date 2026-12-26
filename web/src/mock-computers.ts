// 演示用的电脑：加 &computers=1 有两台，一台在线一台离线，还有 12 个文件夹要改绑；点「接入电脑」几秒后多一台。
import type { ComputerView, ConnectCommands, HobAddress } from "../../shared/computers.ts";
import type { HobEvent } from "../../shared/types.ts";
import type { HobApi } from "./api.ts";

const program = "~/.hob-connect/connect.mjs", windowsProgram = "$HOME/.hob-connect/connect.mjs";

export const demoAddresses: HobAddress[] = [
  { url: "https://hob-box.tail9a21.ts.net", kind: "tailscale" },
  { url: "http://192.168.1.42:30148", kind: "lan" },
  { url: "http://127.0.0.1:30148", kind: "local" },
];

export function demoCommandsFor(address: string, code = "K7QF-3MXA"): { unix: ConnectCommands; windows: ConnectCommands } {
  const file = `${address}/connect.mjs`;
  const unix = (rest: string) => `mkdir -p ~/.hob-connect && curl -fsSL ${file} -o ${program} && node ${program} ${address} ${rest}`;
  const windows = (rest: string) => `$ProgressPreference='SilentlyContinue'; mkdir -Force ~/.hob-connect | Out-Null; irm ${file} -OutFile ${program}; if ($?) { node ${windowsProgram} ${address} ${rest} }`;
  return {
    unix: { connect: unix(code), both: unix(`${code} --install`), install: `node ${program} ${address} --install` },
    windows: { connect: windows(code), both: windows(`${code} --install`), install: `node ${windowsProgram} ${address} --install` },
  };
}

export const demoCommands = demoCommandsFor(demoAddresses[0]!.url);

export function mockComputers(emit: (event: HobEvent) => void, some: boolean): Pick<HobApi, "computers" | "pairComputer" | "patchComputer" | "adoptFolders" | "deleteComputer"> {
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  let list: ComputerView[] = some ? [
    { id: "studio", name: "studio", hostname: "studio", platform: "linux", user: "me", home: "/home/me", online: true, createdAt: ago(200), lastSeenAt: ago(5), version: "2.0.0" },
    { id: "macbook", name: "MacBook", hostname: "macbook.local", platform: "darwin", home: "/Users/me", online: false, createdAt: ago(90), lastSeenAt: ago(20), assistants: ["planner"] },
  ] : [];
  let missingFolders = some ? 12 : 0;
  return {
    computers: async () => ({ computers: list, missingFolders }),
    adoptFolders: async () => { await new Promise((done) => setTimeout(done, 800)); const moved = missingFolders - 2; missingFolders = 2; return { moved, left: 2 }; },
    pairComputer: async (address?: string) => {
      const picked = demoAddresses.find((item) => item.url === address)?.url ?? demoAddresses[0]!.url;
      setTimeout(() => {
        if (list.some((item) => item.id === "homelab")) return;
        list = [...list, { id: "homelab", name: "homelab", hostname: "homelab", platform: "linux", user: "me", online: true, createdAt: ago(0), version: "2.0.0" }];
        emit({ type: "computers" });
      }, 6000);
      return {
        code: "K7QF-3MXA",
        expiresAt: ago(-1 / 6),
        address: picked,
        addresses: demoAddresses,
        ...demoCommandsFor(picked),
      };
    },
    patchComputer: async (id, body) => {
      list = list.map((item) => {
        if (item.id !== id) return item;
        const { assistants, ...rest } = item;
        const allowed = body.assistants === undefined ? assistants : body.assistants ?? undefined;
        return { ...rest, ...(body.name ? { name: body.name } : {}), ...(allowed ? { assistants: allowed } : {}) };
      });
      return list.find((item) => item.id === id)!;
    },
    deleteComputer: async (id) => { list = list.filter((item) => item.id !== id); return { ok: true }; },
  };
}
