// 自带密码库的进程内 MCP 服务：助手能用的工具、卡片，和 Hob 填登录时用的角色工具。
// 由 PipeTransport + StdioServerTransport（双 PassThrough）在 Hob 进程内直连，不启子进程、不占用户沙箱。
import { PassThrough } from "node:stream";
import { PipeTransport } from "@earendil-works/pi-mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { PluginLoginView } from "../../shared/types.ts";
import {
  deletePassword,
  generatePassword,
  getCredentialSecret,
  listFolders,
  listLogins,
  rootUri,
  saveCredential,
} from "./passwords.ts";

const NO_FOLDER = "__no_folder__";
const emptyObject = z.object({});
const secretInput = z.object({ id: z.string() });
const generateInput = z.object({
  length: z.number(),
  lowercase: z.boolean(),
  uppercase: z.boolean(),
  numbers: z.boolean(),
  symbols: z.boolean(),
});
// 通行密钥：字段名对齐 Bitwarden 的 fido2Credentials；私钥是 PKCS#8 的 ECDSA P-256（base64），和 Chrome 调试协议 addCredential 要的一样
const passkeyInput = z.object({
  credentialId: z.string().min(1),
  rpId: z.string().min(1),
  userHandle: z.string(),
  keyValue: z.string().min(1),
  counter: z.number().int().nonnegative(),
  discoverable: z.boolean(),
  userName: z.string().optional(),
});
const saveInput = z.object({
  id: z.string().optional(),
  name: z.string(),
  uris: z.array(z.string()),
  username: z.string(),
  password: z.string(),
  folder: z.string().optional(),
  totp: z.string().optional(),
  notes: z.string().optional(),
  passkeys: z.array(passkeyInput).optional(),
});
const saveFormInput = z.object({ card_id: z.string(), action: z.any() });

/** 只给界面用的角色工具；list / secret / save 声明了能存取通行密钥（凭据协议的 passkeys: true）。 */
function appOnly(role: "list" | "secret" | "generate" | "save" | "delete") {
  return {
    ui: { visibility: ["app"] },
    "hob/credentials": role === "list" || role === "secret" || role === "save" ? { role, passkeys: true } : role,
  };
}

function emptyResult<T extends Record<string, unknown>>(structuredContent: T) {
  return { content: [] as { type: "text"; text: string }[], structuredContent };
}

function textResult(text: string, meta?: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text }], ...(meta ? { _meta: meta } : {}) };
}

function valueOf(values: Record<string, unknown>, name: string): string {
  const value = values?.[name];
  return value === undefined || value === null ? "" : String(value);
}

function formValue(action: unknown): Record<string, unknown> {
  const rec = action && typeof action === "object" ? (action as Record<string, unknown>).form_value : undefined;
  return rec && typeof rec === "object" ? (rec as Record<string, unknown>) : {};
}

function folderOf(values: Record<string, unknown>): string {
  const folder = valueOf(values, "folder");
  return folder === NO_FOLDER ? "" : folder;
}

function loginLabel(login: PluginLoginView, separator = "、"): string {
  const values: string[] = [];
  if (login.hasPassword) values.push("密码");
  if (login.hasTotp) values.push("两步验证");
  if (login.hasPasskey) values.push("通行密钥");
  return values.length ? values.join(separator) : "无";
}

function savedCard(values: Record<string, unknown>, folder?: string, status?: string) {
  const row = (label: string, value: string) => ({
    tag: "column_set",
    background_style: "light",
    columns: [
      { weight: 1, elements: [{ tag: "div", text: label }] },
      { weight: 5, elements: [{ tag: "div", text: value }] },
    ],
  });
  const elements: Record<string, unknown>[] = [
    row("名称", valueOf(values, "name")),
    row("网址", valueOf(values, "url") || "（没填）"),
    row("用户名", valueOf(values, "username") || "（没填）"),
    row("密码", valueOf(values, "password") ? "已填写" : "未填写"),
  ];
  if (valueOf(values, "totp")) elements.push(row("两步验证", "已填写"));
  if (valueOf(values, "notes")) elements.push(row("备注", valueOf(values, "notes")));
  elements.push({ tag: "div", icon: "check", text: status || (folder ? `已保存到「${folder}」` : "已保存") });
  return { header: { title: "保存登录信息" }, body: { elements } };
}

async function saveLoginCard(
  home: string,
  { name, url, username, folder, notes }: { name?: string; url?: string; username?: string; folder?: string; notes?: string } = {},
) {
  const folderNames = await listFolders(home);
  const options = [
    ...folderNames.map((entry) => ({ text: entry, value: entry })),
    { text: "不放进文件夹", value: NO_FOLDER },
  ];
  const initial = folder && options.some((option) => option.value === folder) ? { initial_option: folder } : {};
  return {
    config: { callback_tool: "save_login_submit" },
    header: { title: "保存登录信息" },
    body: {
      elements: [{
        tag: "form",
        name: "login",
        elements: [
          {
            tag: "column_set",
            columns: [
              { weight: 1, elements: [{ tag: "input", name: "name", label: "名称", default_value: name || "", required: true }] },
              { weight: 1, elements: [{ tag: "select_static", name: "folder", label: "文件夹", options, placeholder: "不放进文件夹", display: "dropdown", ...initial }] },
            ],
          },
          { tag: "input", name: "url", label: "网址", default_value: rootUri(url || ""), input_type: "text" },
          { tag: "input", name: "username", label: "用户名", default_value: username || "", input_type: "text" },
          { tag: "input", name: "password", label: "密码", input_type: "password", generate: true, required: true },
          { tag: "input", name: "totp", label: "两步验证密钥", input_type: "password" },
          { tag: "input", name: "notes", label: "备注", default_value: notes || "", input_type: "multiline_text" },
          { tag: "button", name: "cancel", text: "取消", type: "default" },
          { tag: "button", name: "save", text: "保存", type: "primary_filled", form_action_type: "submit" },
        ],
      }],
    },
  };
}

export function createVaultMcpServer(home: string): McpServer {
  const server = new McpServer({ name: "vault", version: "1.0.0" }, { capabilities: { tools: {} } });

  server.registerTool("list_logins", {
    description: "列出密码库里存的登录：名称、用户名、网址、所在文件夹、存了哪些内容（密码、两步验证、通行密钥）。不返回密码，也不返回备注。参数 search 按名称、用户名或网址筛选，folder 只看某个文件夹，都可以不填。",
    inputSchema: z.object({ search: z.string().optional(), folder: z.string().optional() }),
  }, async ({ search, folder }) => {
    const logins = await listLogins(home, { search, folder });
    if (!logins.length) return textResult(search ? `密码库里没有匹配「${search}」的登录。` : "密码库里没有登录。");
    const shown = logins.slice(0, 50);
    const lines = [
      `共 ${logins.length} 条`,
      ...shown.map((login) => `${login.name} · ${login.username} · ${login.uris[0] || ""} · ${login.folder || "无文件夹"} · 存了：${loginLabel(login)}`),
    ];
    if (logins.length > 50) lines.push(`还有 ${logins.length - 50} 条，用 search 缩小范围`);
    return textResult(lines.join("\n"));
  });

  server.registerTool("save_login", {
    description: "出一张卡片，让用户把一个登录存进密码库：名称、文件夹、网址、用户名、密码、可选的两步验证密钥、备注。密码和两步验证密钥由用户在卡片里填写（密码也可点「生成」），直接交给密码库，不经过你。参数都是预填到卡片上的值，可以不填；notes 是这个账号用来做什么的，用户也能改。用户保存或取消后会告诉你结果。",
    inputSchema: z.object({
      name: z.string().optional(),
      url: z.string().optional(),
      username: z.string().optional(),
      folder: z.string().optional(),
      notes: z.string().optional(),
    }),
  }, async (values) =>
    textResult("保存登录的卡片已显示给用户，用户填好保存后会告诉你结果。", { "hob/card": await saveLoginCard(home, values) }),
  );

  server.registerTool("save_login_submit", {
    description: "保存登录卡片的回调。",
    inputSchema: saveFormInput,
    _meta: { ui: { visibility: ["app"] } },
  }, async ({ action }) => {
    const values = formValue(action);
    const actionObj = action && typeof action === "object" ? (action as Record<string, unknown>) : {};
    const actionVal = actionObj.value && typeof actionObj.value === "object" ? (actionObj.value as Record<string, unknown>) : {};
    const button = actionObj.name || actionVal.name || actionVal.action;
    if (button === "cancel") return textResult("用户取消了保存登录。", { "hob/card": savedCard(values, undefined, "已取消") });
    const password = valueOf(values, "password");
    const totp = valueOf(values, "totp");
    const url = rootUri(valueOf(values, "url"));
    const folder = folderOf(values);
    const notes = valueOf(values, "notes");
    try {
      const result = await saveCredential(home, {
        name: valueOf(values, "name"),
        uris: url ? [url] : [],
        username: valueOf(values, "username"),
        password,
        ...(folder ? { folder } : {}),
        ...(totp ? { totp } : {}),
        ...(notes ? { notes } : {}),
      });
      return textResult(
        `用户在密码库存好了登录：${valueOf(values, "name")}（${valueOf(values, "username")}），文件夹「${result.folder || ""}」。`,
        { "hob/card": savedCard({ ...values, url }, result.folder) },
      );
    } catch (error) {
      let message = String(error instanceof Error ? error.message : error);
      if (password) message = message.replaceAll(password, "[已隐藏]");
      if (totp) message = message.replaceAll(totp, "[已隐藏]");
      if (notes) message = message.replaceAll(notes, "[已隐藏]");
      return { content: [] as { type: "text"; text: string }[], _meta: { "hob/toast": { type: "error", content: message } } };
    }
  });

  server.registerTool("credentials_list", { inputSchema: emptyObject, _meta: appOnly("list") }, async () =>
    emptyResult({ logins: await listLogins(home) }),
  );
  server.registerTool("credentials_secret", { inputSchema: secretInput, _meta: appOnly("secret") }, async ({ id }) =>
    emptyResult((await getCredentialSecret(home, id)) as unknown as Record<string, unknown>),
  );
  server.registerTool("credentials_generate", { inputSchema: generateInput, _meta: appOnly("generate") }, async (values) =>
    emptyResult(generatePassword(values)),
  );
  server.registerTool("credentials_save", { inputSchema: saveInput, _meta: appOnly("save") }, async (values) =>
    emptyResult(await saveCredential(home, values)),
  );
  server.registerTool("credentials_delete", { inputSchema: secretInput, _meta: appOnly("delete") }, async ({ id }) => {
    await deletePassword(home, id);
    return emptyResult({});
  });

  return server;
}

/** 用 PipeTransport + 双 PassThrough 在 Hob 进程内接起自带密码库 MCP，不经过子进程或用户沙箱。 */
export function createBuiltinVaultTransport(home: string): PipeTransport {
  return new PipeTransport({
    open: async ({ onStdout }) => {
      const toServer = new PassThrough();
      const fromServer = new PassThrough();
      fromServer.on("data", (chunk: Buffer) => onStdout(chunk));
      const server = createVaultMcpServer(home);
      const transport = new StdioServerTransport(toServer, fromServer);
      let closed = false;
      let resolveExited!: () => void;
      const exited = new Promise<void>((resolve) => {
        resolveExited = resolve;
      });
      await server.connect(transport);
      const prevOnClose = transport.onclose;
      transport.onclose = () => {
        prevOnClose?.();
        resolveExited();
      };
      const shutdown = () => {
        if (closed) return;
        closed = true;
        toServer.end();
        void server.close().catch(() => {}).finally(() => {
          fromServer.end();
          resolveExited();
        });
      };
      return {
        write: (data) => {
          if (!closed) toServer.write(data);
        },
        closeStdin: shutdown,
        close: shutdown,
        exited,
      };
    },
  });
}
