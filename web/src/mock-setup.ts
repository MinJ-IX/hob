// 演示：主助手帮用户接电脑、接聊天渠道时，对话里的卡在每一步长什么样。
import type { CardRecord, Item } from "../../shared/types.ts";
import { demoAddresses, demoCommands } from "./mock-computers.ts";

const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const button = (text: string, kind: string, type: "default" | "primary_filled" | "danger") => ({ tag: "button" as const, text, type, behaviors: [{ type: "callback" as const, value: { kind } }] });

const TALK: Record<string, [ask: string, reply: string]> = {
  user: ["把我书房那台电脑也接进来吧，画图软件在那上面", "好。在书房那台电脑上运行下面这条命令，接好以后我就能用上面的软件了。"],
  confirm: ["家里还有两台，能直接帮我接上吗？", "能。这两台都可以从已经接入的 studio 登录过去，你同意以后我去接，不用你动手。"],
  remove: ["旧笔记本已经送人了，从 Hob 里去掉吧", "好，确认一下就移除。"],
  "channel-scan": ["出门在外也想问你菜谱，把微信接上吧", "好。用手机扫下面卡片上的二维码，接好以后在微信里就能找我。"],
  "channel-expired": ["昨天那张接微信的卡我没顾上扫", "卡片还在，二维码过期了，点「重新开始」换一个新的就行。"],
  "channel-token": ["读书会的成员都在用 Telegram，把你接过去", "好。按卡片上的说明建一个机器人，把令牌填在卡片里，不用发给我。"],
  "channel-feishu": ["社区合唱团的排练通知想在飞书里问你", "好。扫码可以直接建应用；想用已有的应用，就选「手动填写」。"],
  "channel-pair": ["机器人令牌填好了，下一步呢？", "还差配对：按卡片上的提示，在 Telegram 里把配对码发给机器人。"],
  "channel-connecting": ["配对码发过去了", "收到，正在等线路上线。"],
  "channel-done": ["园艺打卡也想在微信里做，接一下", "好。用手机扫卡片上的二维码。"],
  "channel-remove": ["读书会散了，Telegram 那个机器人删掉吧", "好，确认一下就删除。"],
};

const CHANNELS: Record<string, [platform: string, platformName: string, line?: string]> = {
  "channel-scan": ["weixin", "微信"],
  "channel-expired": ["weixin", "微信"],
  "channel-token": ["telegram", "Telegram"],
  "channel-feishu": ["feishu", "飞书"],
  "channel-pair": ["telegram", "Telegram", "ln-new"],
  "channel-connecting": ["weixin", "微信", "ln-setup"],
  "channel-done": ["weixin", "微信", "ln-setup"],
};

export function setupCardsDemo(card: string): { card: CardRecord; items: Item[] } {
  const [ask, reply] = TALK[card] ?? TALK.user!;
  const base = { id: `c-demo-setup-${card}`, owner: { type: "assistant" as const, assistantId: "hob" }, version: 1, status: "open" as const, createdAt: at(-1) };
  const setup = {
    kind: "computer" as const,
    name: "书房电脑",
    system: "unix" as const,
    address: demoAddresses[0]!.url,
    addresses: demoAddresses,
    ...demoCommands,
    expiresAt: at(card === "expired" ? -1 : 9),
  };
  const channel = CHANNELS[card];
  const record: CardRecord = channel ? {
    ...base, card: { schema: "2.0", header: { title: `接入${channel[1]}` }, body: { elements: [] } },
    setup: {
      kind: "channel", platform: channel[0], platformName: channel[1], node: { kind: "assistant", assistantId: "hob" }, nodeName: "Hob",
      ...(channel[2] ? { line: channel[2] } : {}), ...(card === "channel-done" ? { botName: "微信助手", outcome: "joined" as const } : {}),
    },
    ...(card === "channel-done" ? { status: "done" as const } : {}),
  } : card === "channel-remove" ? {
    ...base, confirm: { action: "channels.remove", args: {} },
    card: { schema: "2.0", header: { title: "删除线路：读书会机器人" }, body: { elements: [
      { tag: "markdown", content: "将清除已保存的凭据，Hob 中的对话会保留。" },
      button("取消", "cancel", "default"), button("删除", "confirm", "danger"),
    ] } },
  } : card === "confirm" ? {
    ...base, confirm: { action: "computers.pair", args: {} },
    card: { schema: "2.0", header: { title: "接入 2 台电脑" }, body: { elements: [
      { tag: "markdown", content: "- **homelab** · macOS / Linux\n- **客厅主机** · Windows\n\n同意后，助手会在以上电脑上安装连接程序，并设为自动连接。接入后，助手能在这些电脑上执行命令、读写文件。" },
      button("取消", "cancel", "default"), button("同意接入", "confirm", "primary_filled"),
    ] } },
  } : card === "remove" ? {
    ...base, confirm: { action: "computers.remove", args: {} },
    card: { schema: "2.0", header: { title: "移除电脑：旧笔记本" }, body: { elements: [
      { tag: "markdown", content: "移除后，助手无法再使用这台电脑，电脑上的文件不受影响。" },
      button("取消", "cancel", "default"), button("移除", "confirm", "danger"),
    ] } },
  } : {
    ...base, card: { schema: "2.0", header: { title: "接入电脑：书房电脑" }, body: { elements: [] } },
    setup: { ...setup, ...(card === "waiting" ? { computer: "den" } : {}), ...(card === "done" ? { computer: "den", name: "den", outcome: "joined" as const } : {}) },
    ...(card === "done" ? { status: "done" as const } : {}),
  };
  return {
    card: record,
    items: [
      { kind: "user", id: "setup-ask", at: at(-3), text: ask },
      { kind: "assistant", id: "setup-reply", at: at(-2), text: reply },
      { kind: "card", id: "setup-card", at: at(-1), cardId: record.id },
      ...(card === "done" ? [{ kind: "assistant" as const, id: "setup-after", at: at(0), text: "接好了，书房电脑在线。上面装着 Krita 和 Inkscape，要先做哪张图？" }] : []),
      ...(card === "channel-done" ? [{ kind: "assistant" as const, id: "setup-after", at: at(0), text: "微信接好了。今天给哪几盆浇了水，直接在那边告诉我就行。" }] : []),
    ],
  };
}
