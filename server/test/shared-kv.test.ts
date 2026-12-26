import { afterAll, describe, expect, it } from "vitest";
import { localKv, openKv, type SharedKv } from "../src/shared-kv.ts";

/** 平时只测进程内的；填了 HOB_TEST_REDIS_URL 就连真的 Redis 再跑一遍。 */
const url = process.env.HOB_TEST_REDIS_URL;
const kinds: [string, () => Promise<SharedKv>][] = [["进程内", () => openKv("")], ...(url ? [["Redis", () => openKv(url)] as [string, () => Promise<SharedKv>]] : [])];

describe.each(kinds)("共用的小数据：%s", (_name, open) => {
  const opened = open();
  afterAll(async () => (await opened).close());

  it("存、取、删；取走就没了；到时间自己没", async () => {
    const kv = await opened;
    await Promise.all(["a", "b", "n"].map((key) => kv.delete(key)));
    expect(await kv.get("a")).toBeNull();
    await kv.set("a", "一");
    expect(await kv.get("a")).toBe("一");
    expect(await kv.getAndDelete("a")).toBe("一");
    expect(await kv.getAndDelete("a")).toBeNull();
    await kv.set("b", "短", 1);
    expect(await kv.get("b")).toBe("短");
    expect(await Promise.all([1, 2, 3].map(() => kv.increment("n", 1)))).toEqual([1, 2, 3]);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(await kv.get("b")).toBeNull();
    expect(await kv.increment("n", 1)).toBe(1);
  });
});

it("进程内的：后面的加一不延长时间", async () => {
  let now = 0;
  const kv = localKv(() => now);
  await kv.increment("n", 10);
  now = 9_000;
  expect(await kv.increment("n", 10)).toBe(2);
  now = 10_000;
  expect(await kv.increment("n", 10)).toBe(1);
});

it("连不上 Redis：启动就报错，说清是哪个配置", async () => {
  await expect(openKv("redis://127.0.0.1:1")).rejects.toThrow("HOB_REDIS_URL");
});
