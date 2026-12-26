// 聊天渠道的演示数据：三种来路的平台（填令牌、扫码登录、平台推网址）和各种状态的线路。
import type { AssistantSummary, AssistantTopicSummary, CardRecord, ChannelLineView, ChannelLoginResult, ChannelPlatformView, ChannelsView, ChannelTakeoverTopic, GroupItem, GroupSummary, HobEvent, Item, OwnerNodeRef } from "../../shared/types.ts";
import { ApiError, type HobApi } from "./api.ts";
import { nodeKey } from "./channels-view.ts";

type ChannelApi = Pick<HobApi, "channels" | "testChannel" | "createChannel" | "startChannelLogin" | "pollChannelLogin" | "submitChannelLogin" | "cancelChannelLogin" | "patchChannel" | "deleteChannel" | "regenerateChannelPairing" | "clearChannelOwner" | "bindChannel" | "setChannelPublicUrl">;

const QR =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 33 33" shape-rendering="crispEdges"><path fill="#ffffff" d="M0 0h33v33H0z"/><path stroke="#111111" d="M2 2.5h7m1 0h2m2 0h1m2 0h2m2 0h1m2 0h7M2 3.5h1m5 0h1m3 0h3m3 0h3m3 0h1m5 0h1M2 4.5h1m1 0h3m1 0h1m1 0h2m3 0h1m3 0h1m1 0h2m1 0h1m1 0h3m1 0h1M2 5.5h1m1 0h3m1 0h1m2 0h1m4 0h2m1 0h4m1 0h1m1 0h3m1 0h1M2 6.5h1m1 0h3m1 0h1m2 0h1m2 0h4m1 0h2m3 0h1m1 0h3m1 0h1M2 7.5h1m5 0h1m1 0h2m1 0h1m1 0h2m1 0h2m2 0h1m1 0h1m5 0h1M2 8.5h7m1 0h1m1 0h1m1 0h1m1 0h1m1 0h1m1 0h1m1 0h1m1 0h7M11 9.5h1m1 0h1m1 0h1m5 0h2M2 10.5h1m1 0h1m3 0h2m1 0h2m1 0h1m1 0h3m3 0h1m2 0h1m2 0h1m1 0h1M2 11.5h1m2 0h1m1 0h1m2 0h2m3 0h2m1 0h2m1 0h2m1 0h1m4 0h2M2 12.5h1m1 0h1m1 0h1m1 0h3m3 0h5m2 0h2m3 0h3m1 0h1M2 13.5h1m1 0h3m2 0h4m7 0h2m1 0h3m1 0h1M2 14.5h1m1 0h1m1 0h1m1 0h1m1 0h1m1 0h3m1 0h3m2 0h2m1 0h2m4 0h1M3 15.5h1m1 0h3m1 0h4m1 0h4m2 0h3m1 0h2m3 0h2M3 16.5h4m1 0h1m2 0h1m2 0h2m1 0h1m1 0h1m1 0h3m2 0h1m3 0h1M2 17.5h2m3 0h1m1 0h2m2 0h1m1 0h2m1 0h1m2 0h2m2 0h2M4 18.5h1m1 0h4m2 0h5m3 0h1m1 0h1m1 0h2m4 0h1M4 19.5h1m7 0h2m3 0h1m1 0h4m1 0h2m2 0h3M2 20.5h2m4 0h1m1 0h1m4 0h4m2 0h1m3 0h1m1 0h1m2 0h1M5 21.5h1m1 0h1m5 0h1m4 0h1m1 0h1m2 0h4M2 22.5h4m1 0h2m6 0h3m4 0h6m1 0h1M10 23.5h2m2 0h2m1 0h2m1 0h1m1 0h1m3 0h3m1 0h1M2 24.5h7m1 0h1m1 0h3m2 0h2m1 0h1m1 0h1m1 0h1m1 0h1m3 0h1M2 25.5h1m5 0h1m2 0h1m1 0h1m1 0h1m1 0h1m2 0h3m3 0h1m2 0h1M2 26.5h1m1 0h3m1 0h1m2 0h1m3 0h1m1 0h1m3 0h7m1 0h2M2 27.5h1m1 0h3m1 0h1m2 0h2m1 0h2m1 0h2m1 0h4m2 0h3m1 0h1M2 28.5h1m1 0h3m1 0h1m1 0h1m5 0h2m1 0h1m3 0h1m1 0h2m2 0h2M2 29.5h1m5 0h1m2 0h1m1 0h3m5 0h1m5 0h1M2 30.5h7m1 0h1m1 0h1m3 0h3m3 0h2m2 0h1m3 0h1"/></svg>';
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

export function mockChannels({ db, emit, L, scene }: {
  db: { assistants: AssistantSummary[]; assistantTopics: AssistantTopicSummary[]; groups: GroupSummary[]; items: Record<string, Item[]>; groupItems: Record<string, GroupItem[]>; cards?: Record<string, CardRecord> };
  emit: (event: HobEvent) => void;
  L: (zh: string, en: string) => string;
  scene: string;
}): ChannelApi {
  const platforms: ChannelPlatformView[] = [
    { id: "telegram", name: "Telegram", threads: true, config: [{ key: "token", title: L("机器人令牌", "Bot token"), description: L("找 @BotFather 新建一个机器人，它会给你。", "Create a bot with @BotFather to get one."), sensitive: true, required: true }] },
    { id: "weixin", name: L("微信", "WeChat"), hasLogin: true, config: [] },
    {
      id: "feishu", name: L("飞书", "Feishu"), hasLogin: true, threads: true, config: [{ key: "appId", title: "App ID" }, { key: "secret", title: "App Secret", sensitive: true }],
      setup: L("1. 打开[飞书开放平台](https://open.feishu.cn/app)，点「创建企业自建应用」。\n2. 进「权限管理」，点「批量导入/导出权限」，把下面这段粘进去：\n\n   ```json\n   {\"scopes\":{\"tenant\":[\"im:message\",\"im:resource\",\"im:chat\"],\"user\":[]}}\n   ```\n\n3. 把 App ID 和 App Secret 抄到下面，点「下一步」。", "1. Open the [Feishu developer console](https://open.feishu.cn/app) and create a custom app.\n2. Under Permissions, select Batch import and paste this:\n\n   ```json\n   {\"scopes\":{\"tenant\":[\"im:message\",\"im:resource\",\"im:chat\"],\"user\":[]}}\n   ```\n\n3. Copy the App ID and App Secret into the fields below, then select Next."),
    },
  ];
  const me = { userId: "10086", name: L("小林", "Sam"), chatId: "10086" };
  const pairing = () => ({ code: "7K4M9P2X", expiresAt: minutesAgo(-23 * 60), url: "https://chat.example.test/hob_inbox_bot?start=7K4M9P2X", qrSvg: QR });
  let publicUrl: string | undefined = "https://hob.example.test";
  const lines: ChannelLineView[] = [
    { id: "ln-ok", platform: "telegram", config: {}, secrets: { token: true }, botName: "@hob_planner_bot", owner: me, node: { kind: "assistant", assistantId: db.assistants.some((item) => item.id === "planner") ? "planner" : "page" }, createdAt: minutesAgo(9000), threads: true, status: { state: "online", notes: [L("机器人未开启话题模式，所有话题显示在同一个聊天中，发送 /topics 可切换。", "Topics are off for this bot, so they share one chat. Switch with /topics.")] } },
    { id: "ln-down", platform: "weixin", config: {}, secrets: {}, botName: L("微信小助手", "WeChat helper"), owner: me, node: { kind: "assistant", assistantId: "hob" }, createdAt: minutesAgo(4000), waiting: 2, status: { state: "error", detail: L("微信登录已失效，请在「设置 → 渠道」中重新登录。", "The sign-in expired. Sign in again.") } },
    { id: "ln-hook", platform: "feishu", config: { appId: "cli_demo" }, secrets: { secret: true }, botName: L("家里的机器人", "Home bot"), owner: me, ...(db.groups.some((item) => item.id === "g-home") ? { node: { kind: "group", groupId: "g-home" } } : {}), createdAt: minutesAgo(3000), threads: true, webhook: "https://hob.example.test/api/channels/hook/ln-hook", status: { state: "online" } },
    { id: "ln-new", platform: "telegram", config: {}, secrets: { token: true }, botName: "@hob_inbox_bot", pairing: pairing(), createdAt: minutesAgo(1), status: { state: "online" } },
  ];
  const logins = new Map<string, { platform: string; lineId?: string; polls: number; card?: string }>();
  // 接入卡演示里「已经建好、还在连」的那条线路
  if (scene === "setup-cards") {
    delete lines.find((line) => line.id === "ln-down")!.node;
    lines.push({ id: "ln-setup", platform: "weixin", config: {}, secrets: {}, botName: L("微信助手", "WeChat bot"), owner: me, node: { kind: "assistant", assistantId: "hob" }, createdAt: minutesAgo(1), status: { state: "connecting" } });
  }
  /** 接入卡做到了哪一步，写回卡片 */
  const onCard = (id: string, patch: { line: string; botName?: string; outcome?: "joined" }) => {
    const card = db.cards![id]!;
    if (card.setup?.kind !== "channel") return;
    Object.assign(card, { version: (card.version ?? 1) + 1, setup: { ...card.setup, ...patch }, ...(patch.outcome ? { status: "done" } : {}) });
    emit({ type: "card", card: structuredClone(card) });
  };
  const nodeOf = (card?: string) => {
    const setup = card ? db.cards?.[card]?.setup : undefined;
    return setup?.kind === "channel" ? { node: setup.node } : {};
  };
  const find = (id: string) => {
    const line = lines.find((item) => item.id === id);
    if (!line) throw new ApiError(404, L("线路不存在。", "This line no longer exists."));
    return line;
  };

  const badges = (publish: boolean) => {
    const badge = (node: OwnerNodeRef, parent?: OwnerNodeRef) => {
      const of = (key: OwnerNodeRef) => lines.find((line) => line.node && nodeKey(line.node) === nodeKey(key)), above = parent && of(parent), line = above ?? of(node);
      return line && { platform: line.platform, lineId: line.id, ...(above ? { follow: true as const } : {}) };
    };
    for (const item of db.assistants) { item.channel = badge({ kind: "assistant", assistantId: item.id }); if (publish) emit({ type: "assistant", assistant: { ...item } }); }
    for (const item of db.assistantTopics) { item.channel = badge({ kind: "assistantTopic", assistantId: item.assistantId, topicId: item.id }, { kind: "assistant", assistantId: item.assistantId }); if (publish) emit({ type: "assistant_topic", topic: { ...item } }); }
    for (const item of db.groups) { item.channel = item.parentId ? badge({ kind: "groupTopic", topicId: item.id }, { kind: "group", groupId: item.parentId }) : badge({ kind: "group", groupId: item.id }); if (publish) emit({ type: "group", group: { ...item } }); }
  };
  const changed = (line: ChannelLineView) => { badges(true); return { line: structuredClone(line) }; };
  const view = (): ChannelsView => structuredClone({ ...(publicUrl ? { publicUrl } : {}), baseUrl: publicUrl ?? "https://hob.example.test", platforms, lines });

  const said: Item[] = [
    {
      kind: "user",
      id: "cv-1",
      at: minutesAgo(14),
      text: L(
        "下周三下午我有两个会撞在一起了，帮我看看怎么挪最省事，顺便把要提前准备的材料列一张小清单给我。",
        "Two meetings overlap next Wednesday afternoon. Help me find the easiest way to shift them and list what to prepare.",
      ),
      via: "telegram",
    },
    {
      kind: "assistant",
      id: "cv-2",
      at: minutesAgo(13),
      text: L(
        "看过了你的日程：14:00 的季度复盘人最多，建议不动；14:30 的供应商对账只有双方，往后挪到 16:00 最稳妥，中间还能留半小时整理纪要。\n\n下面这张卡片里列好了改期前需要确认的三件事：",
        "Reviewed your calendar: keep the 14:00 quarterly review and move the 14:30 vendor sync to 16:00, leaving 30 minutes for notes.\n\nHere is a checklist of three items to confirm before rescheduling:",
      ) +
        "\n\n" +
        [
          `<card title="${L("下周三改期核对", "Wednesday reschedule check")}" subtitle="${L("日程统筹 · 14:30 → 16:00", "Planner · 14:30 → 16:00")}" badge="${L("待确认", "Review")}">`,
          `<stat label="${L("冲突时段", "Overlap")}" value="14:30–15:30" />`,
          `<text>${L("1. 通知对方把对账改到 16:00\n2. 导出上月对账单 PDF\n3. 提前 15 分钟发会议链接", "1. Confirm 16:00 with the vendor\n2. Export last month's statement PDF\n3. Send the meeting link 15 minutes early")}</text>`,
          "</card>",
        ].join("\n"),
      via: "telegram",
    },
    {
      kind: "assistant",
      id: "cv-3",
      at: minutesAgo(10),
      text: [
        `<card title="${L("会议室已预留", "Room reserved")}" subtitle="${L("3 楼东侧 · 16:00–17:00", "3F East · 16:00–17:00")}" badge="${L("已完成", "Done")}" tone="success">`,
        `<text>${L("已同步更新日历并附带对账清单链接。", "Calendar updated with the statement checklist link.")}</text>`,
        "</card>",
      ].join("\n"),
      via: "telegram",
    },
    { kind: "user", id: "cv-4", at: minutesAgo(6), text: L("好", "OK"), via: "weixin" },
    { kind: "assistant", id: "cv-5", at: minutesAgo(5), text: L("收到", "Got it"), via: "weixin" },
  ];
  if (scene.startsWith("channels-")) {
    badges(false);
    if (scene === "channels-via") db.items.planner = said;
    else for (const key of ["planner", "planner@tp-move"]) for (const item of db.items[key] ?? []) if (item.kind === "user" || item.kind === "assistant") item.via = "telegram";
    for (const item of (db.groupItems["g-home"] ?? []).slice(-4)) if (item.kind === "user" || item.kind === "assistant") item.via = "feishu";
  }

  const qrStep = (sessionId: string, name = platforms.find((item) => item.id === logins.get(sessionId)!.platform)!.name): ChannelLoginResult => ({ sessionId, step: { kind: "qr", qrSvg: QR, message: L(`用手机上的${name}扫这个二维码`, `Scan this code with ${name} on your phone`) } });
  /** 登录登好了：线路在了，从接入卡来的话卡也完成了 */
  const signedIn = (sessionId: string): ChannelLoginResult => {
    const { platform, lineId, card } = logins.get(sessionId)!;
    const line: ChannelLineView = lineId ? find(lineId) : { id: `ln-${lines.length}`, platform, config: {}, secrets: {}, owner: me, createdAt: minutesAgo(0), status: { state: "online" } };
    line.status = { state: "online" };
    delete line.waiting;
    if (!lineId) lines.push(Object.assign(line, nodeOf(card), card ? { botName: L("新机器人", "New bot") } : {}));
    if (card) onCard(card, { line: line.id, botName: line.botName, outcome: "joined" });
    return { sessionId, step: { kind: "done" }, ...changed(line) };
  };
  return {
    channels: async () => view(),
    testChannel: async () => ({ ok: true, botName: "@hob_demo_bot" }),
    createChannel: async ({ platform, values, botName, card }) => {
      const fields = platforms.find((item) => item.id === platform)!.config;
      const line: ChannelLineView = {
        id: `ln-${lines.length}`, platform, botName: botName ?? "@hob_demo_bot", pairing: pairing(), createdAt: minutesAgo(0), status: { state: "online" },
        ...nodeOf(card),
        config: Object.fromEntries(fields.filter((field) => !field.sensitive).map((field) => [field.key, values[field.key] ?? ""])), secrets: Object.fromEntries(fields.filter((field) => field.sensitive).map((field) => [field.key, true])),
      };
      lines.push(line);
      if (card) onCard(card, { line: line.id });
      return changed(line);
    },
    startChannelLogin: async ({ platform, lineId, card, again, values }) => {
      // 演示 channel-expired：这张卡发出太久了，要点「重新开始」才给新的二维码
      if (!again && card?.endsWith("channel-expired")) throw new ApiError(410, L("二维码已过期，请点击「重新开始」。", "This QR code has expired. Select Start over."));
      const same = card && !again && !Object.keys(values ?? {}).length ? [...logins].find(([, login]) => login.card === card)?.[0] : undefined;
      if (same) return qrStep(same);
      const sessionId = `login-${logins.size}`;
      logins.set(sessionId, { platform: platform ?? find(lineId!).platform, lineId, card, polls: 0 });
      // 自己填的应用不用再扫码
      return Object.keys(values ?? {}).length ? signedIn(sessionId) : qrStep(sessionId);
    },
    pollChannelLogin: async (sessionId) => {
      const login = logins.get(sessionId)!;
      return (login.polls += 1) < 3 ? qrStep(sessionId) : { sessionId, step: { kind: "code", message: L("手机上显示了一串数字，填到这里", "Enter the digits shown on your phone"), needsInput: { key: "code", label: L("验证码", "Code") } } };
    },
    submitChannelLogin: async (sessionId) => signedIn(sessionId),
    cancelChannelLogin: async () => ({ ok: true }),
    patchChannel: async (id, { disabled, name }) => {
      const line = find(id);
      if (name !== undefined) line.name = name.trim() || undefined;
      if (disabled !== undefined) Object.assign(line, { disabled: disabled || undefined, status: { state: disabled ? "disabled" : "online" } });
      return changed(line);
    },
    deleteChannel: async (id) => {
      lines.splice(lines.indexOf(find(id)), 1);
      badges(true);
      return { ok: true };
    },
    regenerateChannelPairing: async (id) => changed(Object.assign(find(id), { pairing: pairing() })),
    clearChannelOwner: async (id) => changed(Object.assign(find(id), { owner: undefined, pairing: pairing() })),
    bindChannel: async (id, { node, takeover }) => {
      const line = find(id);
      const below: ChannelTakeoverTopic[] = lines.filter((item) => item !== line).flatMap(({ id: lineId, platform, botName, node: own }) => {
        if (own?.kind === "assistantTopic" && node?.kind === "assistant" && own.assistantId === node.assistantId) return [{ node: own, topicId: own.topicId, name: db.assistantTopics.find((item) => item.id === own.topicId)?.name ?? own.topicId, lineId, platform, botName }];
        const topic = own?.kind === "groupTopic" && node?.kind === "group" ? db.groups.find((item) => item.id === own.topicId && item.parentId === node.groupId) : undefined;
        return own && topic ? [{ node: own, topicId: topic.id, name: topic.name, lineId, platform, botName }] : [];
      });
      if (below.length && !takeover) throw new ApiError(409, L("下面的话题已经接了线路。", "Topics below already have their own lines."), { takeover: below });
      for (const { lineId } of below) delete find(lineId).node;
      line.node = node ?? undefined;
      return changed(line);
    },
    setChannelPublicUrl: async (url) => {
      publicUrl = url || undefined;
      return view();
    },
  };
}
