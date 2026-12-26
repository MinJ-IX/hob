// 演示用的「设置 → 多用户」：&account=owner 看，加 &members=none 看刚装好、还没有人的样子。
import type { MemberView, MultiUserView } from "../../shared/accounts.ts";
import type { HobApi } from "./api.ts";

export function mockMultiUser(): Pick<HobApi, "multiUser" | "patchMultiUser" | "patchMember" | "deleteMember" | "resetMember"> {
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString(), fresh = new URLSearchParams(globalThis.location?.search).get("members") === "none";
  const member = (id: string, name: string, seen: number, disabled = false): MemberView =>
    ({ id, name, email: `${name.split(" ")[0]!.toLowerCase()}@example.com`, disabled, createdAt: ago(900), lastSeenAt: ago(seen) });
  let view: MultiUserView = {
    signUp: fresh ? "closed" : "open",
    users: fresh ? [] : [member("um1", "Mia Larsen", 0.3), member("um2", "Jonas Lindqvist", 2), member("um3", "Priya Nair", 52), member("um4", "Tom Becker", 900, true)],
    total: 0,
    models: [
      { ref: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "Anthropic", shared: true },
      { ref: "deepseek/deepseek-chat", name: "DeepSeek Chat", provider: "DeepSeek", shared: true },
      { ref: "gateway/qwen-max", name: "qwen-max", provider: "Team gateway", shared: false },
      { ref: "claude-bridge/claude-opus-4-5", name: "Claude Opus 4.5", provider: "Claude subscription", shared: false, personal: true },
    ],
    ways: { search: { on: true, ready: true }, image: { on: true, ready: true }, embedding: { on: true, ready: false } },
  };
  const wait = <T>(value: T) => new Promise<T>((done) => setTimeout(() => done(value), 150));
  const now = (search = "") => { const text = search.toLowerCase(), users = view.users.filter(({ name, email }) => `${name} ${email}`.toLowerCase().includes(text)); return wait({ ...view, users, total: users.length }); };
  const people = (users: MemberView[]) => { view = { ...view, users }; return now(); };
  return {
    multiUser: now,
    patchMultiUser: ({ models, search, image, embedding, ...patch }) => {
      const { ways } = view, on = (what: keyof typeof ways, value?: boolean) => ({ ...ways[what], ...(value === undefined ? {} : { on: value }) });
      view = { ...view, ...patch, ways: { search: on("search", search), image: on("image", image), embedding: on("embedding", embedding) }, ...(models ? { models: view.models.map((item) => ({ ...item, shared: models.includes(item.ref) })) } : {}) };
      return now();
    },
    patchMember: (id, { disabled }) => people(view.users.map((user) => (user.id === id && disabled !== undefined ? { ...user, disabled } : user))),
    deleteMember: (id) => people(view.users.filter((user) => user.id !== id)),
    resetMember: () => wait({ url: "https://hob.example.com/?reset=nV3xQ8rT2mLk7WcZ4pYb9sHd" }),
  };
}
