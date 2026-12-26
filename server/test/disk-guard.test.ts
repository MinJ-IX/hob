import { beforeEach, expect, it, vi } from "vitest";
import { DiskGuard, diskFloor } from "../src/sandbox/disk-guard.ts";

const MB = 1024 ** 2, GB = 1024 ** 3;
/** 假的盘和容器：每次看之前过两秒，step 里改它们 */
let free: number, wrote: Record<string, number>, stopped: string[], clock: number, asked: number;
let guard: DiskGuard;
const look = async (step: () => void = () => {}) => { clock += 2_000; step(); await guard.check(); };
beforeEach(() => {
  free = 15 * GB; wrote = { lin: 40 * GB, wu: 0 }; stopped = []; clock = 0; asked = 0;
  guard = new DiskGuard({
    floor: 10 * GB, free: () => free, now: () => clock,
    written: async () => { asked += 1; return new Map(Object.entries(wrote)); },
    stop: async (id) => { stopped.push(id); delete wrote[id]; },
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
const write = (who: string, bytes: number) => { wrote[who]! += bytes; free -= bytes; };

it("线按盘的大小定", () => {
  expect([40, 100, 868].map((size) => diskFloor(size * GB) / GB)).toEqual([3, 5, 10]);
});

it("离线还远时不问每个容器写了多少", async () => {
  free = 25 * GB;
  await look();
  expect(asked).toBe(0);
});

it("停写得最多的，闲着的不动；以前写得多、现在没在写的也不动", async () => {
  wrote = { lin: 40 * GB, wu: 0, chen: 0 };
  await look();
  await look(() => { write("wu", 3 * GB); write("chen", 1 * GB); });
  expect(stopped).toEqual(["wu"]);
});

it("没有人在写：不管剩多少，谁也不停，只记一次日志", async () => {
  await look(() => { free = 100 * MB; });
  await look(() => write("wu", 10_000));
  await look();
  expect(stopped).toEqual([]);
  expect(console.error).toHaveBeenCalledTimes(1);
});

it("只写了一点的平时不停，真的快没有了才停", async () => {
  free = 9 * GB;
  await look();
  await look(() => write("wu", 20 * MB));
  expect(stopped).toEqual([]);
  await look(() => { free = 900 * MB; write("wu", 5 * MB); });
  expect(stopped).toEqual(["wu"]);
});

it("停完还低，下一次停下一个；够了就不再停，停掉的那个写过的不算到别人头上", async () => {
  await look();
  await look(() => { write("lin", 4 * GB); write("wu", 2 * GB); });
  expect(stopped).toEqual(["lin"]);
  await look();
  expect(stopped).toEqual(["lin", "wu"]);

  free = 15 * GB; wrote = { lin: 0, wu: 0 }; stopped = []; clock += 60_000;
  await look();
  await look(() => { write("lin", 4 * GB); write("wu", 100 * MB); });
  await look();
  expect(stopped).toEqual(["lin"]);
});

it("剩余空间晚几秒才变，也在写到线以下之前停", async () => {
  await look();
  await look(() => { wrote.wu! += 3 * GB; });
  expect(stopped).toEqual([]);
  await look(() => { wrote.wu! += 3 * GB; });
  expect(stopped).toEqual(["wu"]);
});

it("刚开的容器写的都算最近的；一次没问到的，下次不会把它从头写的都算进来", async () => {
  await look();
  await look(() => { wrote.chen = 0; write("chen", 6 * GB); });
  expect(stopped).toEqual(["chen"]);

  free = 15 * GB; stopped = []; clock += 60_000;
  const all = wrote.lin!;
  await look();
  await look(() => { delete wrote.lin; });
  clock += 8_000;
  await look(() => { wrote.lin = all; });
  expect(stopped).toEqual([]);
});

it("去问写了多少的那一会儿里有人删了大文件：不停", async () => {
  await look();
  write("wu", 6 * GB);
  const check = look();
  free = 30 * GB;
  await check;
  expect(stopped).toEqual([]);
});
