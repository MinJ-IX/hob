// 示例渠道插件共用的最小 MCP 服务：按行读写 JSON-RPC。tools 的键是渠道的角色，写进 _meta["hob/channel"]。
export function serve(tools) {
  const write = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const answer = async ({ method, params }) => {
    if (method === "initialize") return { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "channel", version: "1" } };
    if (method === "tools/list") return { tools: Object.keys(tools).map((role) => ({ name: `channel_${role}`, description: role, inputSchema: { type: "object" }, _meta: { "hob/channel": role } })) };
    if (method !== "tools/call") return {};
    try {
      return { content: [], structuredContent: (await tools[params.name.slice("channel_".length)](params.arguments ?? {})) ?? {} };
    } catch (error) {
      return { content: [{ type: "text", text: error.message }], isError: true };
    }
  };
  let buffer = "";
  process.stdin.setEncoding("utf8").on("data", async (chunk) => {
    const lines = (buffer += chunk).split("\n");
    buffer = lines.pop();
    for (const line of lines.filter(Boolean)) {
      const message = JSON.parse(line);
      if (message.id !== undefined && message.method) answer(message).then((result) => write({ id: message.id, result }));
    }
  }).on("end", () => process.exit(0));
  /** 推给 Hob：{ line, events?, state?, status? } */
  return (params) => write({ method: "notifications/hob/channel", params });
}
