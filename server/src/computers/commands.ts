// 在用户的电脑上运行的命令：从这台 Hob 下载连接程序，再配对。address 是配对地址，多用户时带着 /u/<用户 id>。
import type { ConnectCommands } from "../../../shared/computers.ts";
import { programUrl } from "./program.ts";

export function connectCommands(address: string, code: string): { unix: ConnectCommands; windows: ConnectCommands } {
  const file = programUrl(address);
  const unix = (rest: string) => `mkdir -p ~/.hob-connect && curl -fsSL ${file} -o ~/.hob-connect/connect.mjs && node ~/.hob-connect/connect.mjs ${address} ${rest}`;
  // 5.1 画进度条会拖慢下载；它没有 &&，下载没成功就不往下跑，免得跑了以前下载的
  const windows = (rest: string) => `$ProgressPreference='SilentlyContinue'; mkdir -Force ~/.hob-connect | Out-Null; irm ${file} -OutFile ~/.hob-connect/connect.mjs; if ($?) { node $HOME/.hob-connect/connect.mjs ${address} ${rest} }`;
  return {
    unix: {
      connect: unix(code),
      both: unix(`${code} --install`),
      install: `node ~/.hob-connect/connect.mjs ${address} --install`,
    },
    windows: {
      connect: windows(code),
      both: windows(`${code} --install`),
      install: `node $HOME/.hob-connect/connect.mjs ${address} --install`,
    },
  };
}
