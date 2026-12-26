// 主助手查看、修改 Hob 设置的工具：只给主助手在一对一主对话里使用。
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { t } from "../../shared/i18n.ts";
import type { CardRecord, Place } from "../../shared/types.ts";
import { newId } from "./ids.ts";
import { placeFields } from "./place.ts";
import type { HobRuntime } from "./runtime.ts";
import {
  listSettingsAreas,
  readSettingsArea,
  resolveSecretField,
  updateSettingsArea,
  type SettingsAreaContext,
} from "./settings-areas.ts";
import { bindProblem, nodeTitle } from "./channels/binding.ts";
import { askChannel, askComputer, askConfirm, nodeById, openChannelSetup, type ComputerToPair } from "./setup-cards.ts";
import { sanitizeErrorSummary } from "./text.ts";

type Tool = ToolDefinition<any, any>;

function ok(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined };
}

function fail(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined, isError: true };
}

function endTurn(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined, terminate: true };
}

function formatSettingsChangedNote(changed: string[]): string {
  const translated = changed.map((item) => t(item));
  const sep = t("、");
  const joined = translated.join(sep);
  const summary = translated.length <= 2 || [...joined].length <= 24
    ? joined
    : t("{first}{sep}{second} 等 {n} 项", {
        first: translated[0]!,
        sep,
        second: translated[1]!,
        n: translated.length,
      });
  return t("设置已修改 · {summary}", { summary });
}

/** 主助手记完一条规则后看到的：规则和设置是两回事，哪些事有设置。 */
export function settingsUnchanged(): string {
  const names = listSettingsAreas().filter((area) => area.editable && area.id !== "rules").map((area) => area.name);
  return `规则由助手读了照着做，Hob 的设置没有变。这些事有设置管着，改了设置才真正生效：${names.join("、")}。这条要求属于其中的话，接着用 show_settings 看、用 update_settings 改；不属于就不用管。`;
}

export function buildSettingsTools(
  runtime: HobRuntime,
  assistantId: string,
  place?: Place,
  options: { primary?: boolean } = {},
): Tool[] {
  if (!options.primary || place?.groupId || place?.topicId) return [];

  const ctx: SettingsAreaContext = {
    runtime,
    home: runtime.home,
    releaseSessions: () => runtime.router.releaseSessions(),
  };

  return [
    {
      name: "show_settings",
      label: "查看设置",
      description: "查看 Hob 自己的设置。不填 area 列出有哪几块设置、各在界面哪里；填 area 返回这一块现在的值、每一项是什么意思、能填什么。密钥只显示配没配。",
      parameters: Type.Object({
        area: Type.Optional(Type.String({ description: "可选，哪一块设置的 id；不填列出全部" })),
      }),
      execute: async (_id, params: { area?: unknown }) => {
        const area = typeof params.area === "string" ? params.area.trim() : "";
        if (!area) {
          return ok(
            listSettingsAreas()
              .map((item) => `- ${item.id}｜${item.name}：${item.summary}（${item.where}${item.editable ? "" : "，只读"}）`)
              .join("\n"),
          );
        }
        try {
          return ok(await readSettingsArea(ctx, area));
        } catch (error) {
          return fail(sanitizeErrorSummary(error, { fallback: "查看设置失败，请稍后重试。" }));
        }
      },
    },
    {
      name: "update_settings",
      label: "修改设置",
      description: "修改 Hob 自己的设置，和用户在设置页里改一样，改完马上生效。改之前先用 show_settings 看这一块现在的值和每一项能填什么。密钥、令牌、密码这类值不经过你：要填这类值时用 request_secret 请用户自己填。",
      parameters: Type.Object({
        area: Type.String({ description: "哪一块设置的 id" }),
        changes: Type.Object({}, { additionalProperties: true, description: "要改的项和新值，只写要改的，写法照 show_settings 返回的说明" }),
      }),
      execute: async (_id, params: { area?: unknown; changes?: unknown }) => {
        const area = typeof params.area === "string" ? params.area.trim() : "";
        if (!area) return fail("area 不能为空：先用 show_settings() 查看有哪些设置块。");
        if (!params.changes || typeof params.changes !== "object" || Array.isArray(params.changes)) {
          return fail("changes 必须是一个对象，写明要改的字段和新值。");
        }
        try {
          const outcome = await updateSettingsArea(ctx, area, params.changes as Record<string, unknown>);
          if (outcome.confirm) {
            await askConfirm(runtime, assistantId, place, outcome.confirm);
            return endTurn("已向用户发出确认卡，还没有做；这一轮先到这里，用户同意或取消以后，结果会回到对话。");
          }
          if (outcome.changed.length > 0) {
            await runtime.router.addItem(
              assistantId,
              { kind: "note", icon: "info", text: formatSettingsChangedNote(outcome.changed) },
              place,
            );
          }
          const parts: string[] = [];
          if (outcome.details.length) parts.push(outcome.details.join("；"));
          else parts.push("设置未发生变化（与当前值相同）。");
          if (outcome.effectiveNote) parts.push(outcome.effectiveNote);
          if (outcome.testResult) parts.push(outcome.testResult);
          return ok(parts.join("\n"));
        } catch (error) {
          return fail(sanitizeErrorSummary(error, { fallback: "修改设置失败，请稍后重试。" }));
        }
      },
    },
    {
      name: "connect_computer",
      label: "接入电脑",
      description: "把用户的电脑接进 Hob，接好以后助手能在那台电脑上执行命令、读写文件。接一台，要在它自己上面运行一条命令，由谁运行写在 run_by：me 是你自己去运行，适合你已经能在那台上执行命令的情况（比如从接进来的电脑 SSH 过去），可以一次接几台，用户在卡上同意后命令会交给你；user 是用户自己运行，卡上给出命令和复制按钮，一次一台，接好了你会收到。从一台电脑连到其他几台的做法和注意事项，见「Hob 使用手册」的 references/computers.md。",
      parameters: Type.Object({
        computers: Type.Array(Type.Object({
          name: Type.String({ description: "用户认得出的称呼，比如主机名" }),
          system: Type.Union([Type.Literal("unix"), Type.Literal("windows")], { description: "unix 是 macOS 和 Linux" }),
        }), { minItems: 1, maxItems: 10 }),
        run_by: Type.Union([Type.Literal("me"), Type.Literal("user")]),
      }),
      execute: async (_id, params: { computers: ComputerToPair[]; run_by: "me" | "user" }) => {
        const computers = params.computers.map(({ name, system }) => ({ name: name.trim().slice(0, 40), system }));
        if (computers.some(({ name }) => !name)) return fail("每台电脑都要写 name，让用户认得出是哪一台。");
        if (params.run_by === "user" && computers.length > 1) return fail("用户自己运行时一次接一台：先只写第一台，接好以后再接下一台。");
        try {
          if (params.run_by === "user") {
            await askComputer(runtime, assistantId, place, computers[0]!);
            return endTurn(`已把「${computers[0]!.name}」的接入命令发给用户，这一轮先到这里；他在那台电脑上运行以后，接好了会告诉你。`);
          }
          await askConfirm(runtime, assistantId, place, {
            action: "computers.pair", args: { computers },
            title: computers.length > 1 ? t("接入 {n} 台电脑", { n: computers.length }) : t("接入电脑：{name}", { name: computers[0]!.name }),
            lines: [
              ...computers.map(({ name, system }) => `- **${name}** · ${system === "windows" ? "Windows" : "macOS / Linux"}`),
              "", t("同意后，助手会在以上电脑上安装连接程序，并设为自动连接。接入后，助手能在这些电脑上执行命令、读写文件。"),
            ],
            button: t("同意接入"),
          });
          return endTurn("已请用户确认，这一轮先到这里；他同意以后，每台电脑的命令会交给你去运行。");
        } catch (error) {
          return fail(sanitizeErrorSummary(error, { fallback: "发起接入失败，请稍后重试。" }));
        }
      },
    },
    {
      name: "connect_channel",
      label: "接入聊天渠道",
      description: "用户决定要接一个聊天软件时用，接好以后他能在那边和助手或群说话；他还在问能不能接、怎么接，就先回答他。会发出一张卡，用户在卡上扫码或者填机器人的令牌，再照提示配对，接好了你会收到。令牌这类凭据不经过你，不用问他要。接好的线路要换接到谁、停用、改名、删除，用 update_settings 的 channels。",
      parameters: Type.Object({
        platform: Type.String({ description: "telegram、feishu（飞书和国际版 Lark）、weixin（微信），或者插件带来的平台的 id" }),
        to: Type.Optional(Type.String({ description: "接到谁：助手或群的 id，不写就是你自己" })),
      }),
      execute: async (_id, params: { platform?: unknown; to?: unknown }) => {
        const { channels, store } = runtime;
        const wanted = typeof params.platform === "string" ? params.platform.trim().toLowerCase() : "";
        const platform = channels.platforms().find(({ id, name }) => [id, name, t(name)].some((known) => known.toLowerCase() === wanted));
        if (!platform) return fail(`没有「${wanted}」这个聊天平台。现有：${channels.platforms().map(({ id, name }) => `${id}（${name}）`).join("、")}。别的平台要先装带聊天平台的插件。`);
        const to = typeof params.to === "string" ? params.to.trim() : "";
        const node = to ? nodeById(runtime, to) : { kind: "assistant" as const, assistantId };
        if (node?.kind !== "assistant" && node?.kind !== "group") {
          const known = [...store.assistants(), ...store.groups().filter(({ parentId }) => !parentId)];
          return fail(`to 要写助手或群的 id，没有「${to}」。现有：${known.map(({ id, name }) => `${id}（${name}）`).join("、")}。`);
        }
        // 同一平台那张旧卡建出来的线路会跟着挪过来，不算占用
        const lineId = openChannelSetup(runtime, platform.id)?.line;
        const problem = bindProblem({ lineId, node, store, channelStore: channels.store });
        if (problem) {
          const name = nodeTitle(node, store), describe = (line: { platform: string; botName?: string; id: string }) => `${channels.platform(line.platform)?.name ?? line.platform}，机器人 ${line.botName ?? "未知"}（线路 ${line.id}）`;
          if (problem.takeover) return fail(`不能接到「${name}」，它下面的话题单独接着线路：\n${problem.takeover.map((item) => `- ${item.name}：${describe({ ...item, id: item.lineId })}`).join("\n")}\n请用户先到「设置 → 渠道」里解开，或者接到别的对话。`);
          const taken = channels.store.lineByNode(node);
          return fail(taken ? `「${name}」已经接着一条线路：${describe(taken)}。一个对话只接一条线路，可以接到别的助手或群（to），或者先用 update_settings 的 channels 把那条线路换走。` : problem.error);
        }
        try {
          await askChannel(runtime, assistantId, place, { platform: platform.id, node });
          return endTurn(`已发出接入${platform.name}的卡片，这一轮先到这里；用户在卡上弄好以后，接好了会告诉你。`);
        } catch (error) {
          return fail(sanitizeErrorSummary(error, { fallback: "发起接入失败，请稍后重试。" }));
        }
      },
    },
    {
      name: "request_secret",
      label: "请求填写密钥",
      description: "请用户填一个密钥、令牌或密码：对话里出一张卡，用户在卡上填，Hob 直接存好，你看不到这个值，只会收到填没填好。",
      parameters: Type.Object({
        area: Type.String({ description: "哪一块设置的 id" }),
        field: Type.String({ description: "要填的是哪一项，照 show_settings 返回的名字" }),
        reason: Type.String({ description: "一句话告诉用户为什么要填、去哪拿" }),
      }),
      execute: async (_id, params: { area?: unknown; field?: unknown; reason?: unknown }) => {
        const area = typeof params.area === "string" ? params.area.trim() : "";
        const field = typeof params.field === "string" ? params.field.trim() : "";
        const reason = typeof params.reason === "string" ? params.reason.trim() : "";
        if (!area || !field || !reason) {
          return fail("area、field 和 reason 都要填写清楚。");
        }
        try {
          const resolved = await resolveSecretField(ctx, area, field);
          const formElements = resolved.inputKind === "credentials"
            ? [
                {
                  tag: "input" as const,
                  name: "username",
                  label: t("用户名"),
                  input_type: "text" as const,
                  placeholder: t("请输入代理用户名"),
                  required: false,
                },
                {
                  tag: "input" as const,
                  name: "password",
                  label: t("密码"),
                  input_type: "password" as const,
                  placeholder: t("请输入代理密码"),
                  required: false,
                },
              ]
            : [
                {
                  tag: "input" as const,
                  name: "secret",
                  label: t("密钥"),
                  input_type: "password" as const,
                  placeholder: t("请输入{label}", { label: resolved.label }),
                  required: true,
                },
              ];
          const record: CardRecord = {
            id: newId("c-"),
            owner: { type: "assistant", assistantId },
            secret: { area: resolved.area.id, field: resolved.field, label: resolved.label },
            ...placeFields(place),
            card: {
              schema: "2.0",
              header: {
                title: resolved.label,
                subtitle: reason,
              },
              body: {
                elements: [
                  {
                    tag: "form",
                    name: "secret_form",
                    elements: [
                      ...formElements,
                      {
                        tag: "button",
                        text: t("取消"),
                        type: "default",
                        behaviors: [{ type: "callback", value: { kind: "cancel" } }],
                      },
                      {
                        tag: "button",
                        text: t("保存"),
                        type: "primary_filled",
                        form_action_type: "submit",
                        behaviors: [{ type: "callback", value: { kind: "save" } }],
                      },
                    ],
                  },
                ],
              },
            },
            status: "open",
            createdAt: new Date().toISOString(),
          };
          await runtime.router.addCard(assistantId, record, place);
          return endTurn(`已向用户发出填写「${resolved.label}」的卡片，这一轮先到这里；用户填写或取消后，结果会回到对话。`);
        } catch (error) {
          return fail(sanitizeErrorSummary(error, { fallback: "发起密钥填写失败，请稍后重试。" }));
        }
      },
    },
  ];
}
