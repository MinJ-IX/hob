// 头像表（shared/faces.ts）和服务端的存盘、迁移：预设头像从 PROPS 生成，自己做的存在 avatars/faces/<id>.json；
// 启动时把留在助手身上的自画道具和标志物搬过来（只跑一次、迁之前备份）。
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { allFaces, faceById, faceSprite, PRESET_FACES, setCustomFaces } from "../../shared/faces.ts";
import { lookOf } from "../../shared/look.ts";
import { parseSprite, PROP_IDS, PROPS, validateCustomProp } from "../../shared/sprites.ts";
import type { Assistant, CustomProp } from "../../shared/types.ts";
import { updateAssistant } from "../src/actions.ts";
import { FaceStore, migrateFaces } from "../src/faces.ts";
import { createApp } from "../src/http.ts";
import { makeHob } from "./helpers.ts";
import { existsSync, readFileSync, rmSync, writeFileSync } from "./stored-files.ts";

/** 手上画的一小块白：测试里当自画的那件东西。 */
const PAINT: CustomProp = {
  art: ["................", ".....kkkk.......", "....kwwwwk......", "....kwwwwk......", ".....kkkk......."],
  pal: { w: "#ffffff" },
  dx: 2,
};
const PAINT2: CustomProp = { ...PAINT, dx: 0 };

const legacy = (patch: Partial<Assistant> & { prop?: CustomProp; look?: { emblem?: string; emblemBy?: "model" | "user" } }): Assistant =>
  patch as unknown as Assistant;

describe("头像表", () => {
  it("预设头像从 PROPS 生成：id 就是键、名字用 label、标志物用 emblem、手上拿的就是那个键", () => {
    expect(PRESET_FACES).toHaveLength(PROP_IDS.length);
    for (const face of PRESET_FACES) {
      const prop = PROPS[face.id as keyof typeof PROPS];
      expect(face.preset).toBe(true);
      expect(face.name).toBe(prop.label);
      expect(face.emblem).toBe((prop as { emblem?: string }).emblem);
      expect(face.flame).toBe(face.id);
      expect(faceById(face.id)).toEqual(face);
    }
    // hob 是主助手的，没有标志物
    expect(faceById("hob")).toMatchObject({ name: "主助手", preset: true });
    expect(faceById("hob")!.emblem).toBeUndefined();
  });

  it("sprite 里的头像和颜色：预设用默认色时只写 id，自定义头像一律带颜色", () => {
    setCustomFaces([{ id: "f-shape1", name: "白块", preset: false, flame: PAINT }]);
    try {
      expect(faceSprite("wifi", PROPS.wifi.color)).toBe("wifi");
      expect(faceSprite("wifi", "green")).toBe("wifi:green");
      expect(faceSprite("f-shape1", "orange")).toBe("f-shape1:orange");
      expect(faceSprite("f-shape1", "teal")).toBe("f-shape1:teal");
      expect(parseSprite(faceSprite("f-shape1", "teal"))).toEqual({ face: "f-shape1", color: "teal" });
      expect(allFaces().map((face) => face.id)).toContain("f-shape1");
    } finally {
      setCustomFaces([]);
    }
  });

  it("自己做的头像存盘：写一个、读回来一样；坏掉的文件改名 .bak 留着，不影响别的", () => {
    const hob = makeHob();
    try {
      const faces = new FaceStore(hob.home);
      const created = faces.create({ name: "白块", emblem: "小台灯", emblemBy: "model", flame: PAINT, createdBy: "ops" });
      expect(created.id).toMatch(/^f-[a-z0-9]{6}$/);
      const again = new FaceStore(hob.home);
      const loaded = again.load();
      expect(loaded).toHaveLength(1);
      expect(loaded[0]).toEqual({ ...created, preset: false });
      // 坏掉的文件：不认，改成 .bak，其余照读
      mkdirSync(join(hob.home, "avatars", "faces"), { recursive: true });
      writeFileSync(join(hob.home, "avatars", "faces", "f-broken.json"), "{ 不是 json");
      const third = new FaceStore(hob.home);
      expect(third.load()).toHaveLength(1);
      expect(existsSync(join(hob.home, "avatars", "faces", "f-broken.json.bak"))).toBe(true);
      // 删掉
      third.remove(created.id);
      expect(existsSync(join(hob.home, "avatars", "faces", `${created.id}.json`))).toBe(false);
      expect(new FaceStore(hob.home).load()).toHaveLength(0);
    } finally {
      setCustomFaces([]);
      hob.close();
    }
  });
});

describe("迁移：把助手身上的头像数据搬到头像表", () => {
  it("三种情况各迁成什么样；有备份；跑第二次不重复迁；迁完档案里没有 prop / look 了", () => {
    const hob = makeHob();
    try {
      const { runtime } = hob;
      const store = runtime.store;
      const base = store.assistants().find((assistant) => !assistant.primary)!;
      // 迁移已经在启动时跑过一次（没有旧数据）：清掉标记，按旧数据的现场重来
      const marker = join(hob.home, "system", "faces-migrated.json");
      expect(existsSync(marker)).toBe(true);
      rmSync(marker, { force: true });

      // 1. sprite 是 custom:teal、带着自画的那件和标志物：建成头像，助手指过去
      store.saveAssistant(legacy({ ...base, id: "one", name: "维修", duty: "修东西", sprite: "custom:teal", prop: PAINT, look: { emblem: "小台灯", emblemBy: "model" } }));
      // 2. sprite 是预设头像、还留着一份更早自画的：建成头像，但助手不指过去，留着可以挑
      store.saveAssistant(legacy({ ...base, id: "two", name: "写作", duty: "写东西", sprite: "page", prop: PAINT2, look: { emblem: "一页纸" } }));
      // 3. sprite 是预设头像、标志物另写的（和预设自带的不一样）：建成头像，助手改指它
      store.saveAssistant(legacy({ ...base, id: "three", name: "运维", duty: "机器", sprite: "server:green", look: { emblem: "一把改锥" } }));

      const before = runtime.faces.list().length;
      const result = migrateFaces(hob.home, store, runtime.faces);
      expect(result.status).toBe("migrated");
      expect(result.created).toBe(3);
      expect(runtime.faces.list()).toHaveLength(before + 3);
      expect(result.backupDir).toBeTruthy();
      expect(existsSync(join(result.backupDir!, "assistants", "one", "profile.json"))).toBe(true);

      const one = store.assistant("one")!;
      const oneFace = faceById(parseSprite(one.sprite)!.face)!;
      expect(one.sprite).toBe(`${oneFace.id}:teal`);
      expect(oneFace).toMatchObject({ name: "小台灯", emblem: "小台灯", emblemBy: "model", createdBy: "one", preset: false });
      expect(oneFace.flame).toEqual(PAINT);

      const two = store.assistant("two")!;
      expect(two.sprite).toBe("page");
      const spared = runtime.faces.list().filter((face) => face.createdBy === "two");
      expect(spared).toHaveLength(1);
      expect(spared[0]!.flame).toEqual(PAINT2);

      const three = store.assistant("three")!;
      const threeFace = faceById(parseSprite(three.sprite)!.face)!;
      expect(three.sprite).toBe(`${threeFace.id}:green`);
      expect(threeFace).toMatchObject({ emblem: "一把改锥", flame: "server", createdBy: "three" });

      // 档案里不再有 prop / look
      for (const id of ["one", "two", "three"]) {
        const raw = JSON.parse(readFileSync(join(hob.home, "assistants", id, "profile.json"), "utf8")) as Record<string, unknown>;
        expect(raw.prop, id).toBeUndefined();
        expect(raw.look, id).toBeUndefined();
      }

      // 第二次：标记在，跳过
      const again = migrateFaces(hob.home, store, runtime.faces);
      expect(again).toMatchObject({ status: "skipped", created: 0 });
      expect(runtime.faces.list()).toHaveLength(before + 3);
    } finally {
      setCustomFaces([]);
      hob.close();
    }
  });

  it("草稿里还带着自画的那件：换成头像，建出来的助手指向它", () => {
    const hob = makeHob();
    try {
      const { runtime } = hob;
      runtime.store.saveDraft({
        id: "d-old",
        assistantId: "hob",
        status: "pending",
        name: "巡检",
        sprite: "custom:blue",
        prop: PAINT,
        duty: "每天巡检",
        dutyLong: "每天巡检。",
        routines: [],
        routinesText: "",
        askFirst: [],
        createdAt: new Date().toISOString(),
      } as never);
      rmSync(join(hob.home, "system", "faces-migrated.json"), { force: true });
      migrateFaces(hob.home, runtime.store, runtime.faces);
      const draft = runtime.store.draft("d-old")!;
      expect(parseSprite(draft.sprite)!.color).toBe("blue");
      expect(faceById(parseSprite(draft.sprite)!.face)!.flame).toEqual(PAINT);
      expect((draft as unknown as { prop?: unknown }).prop).toBeUndefined();
    } finally {
      setCustomFaces([]);
      hob.close();
    }
  });

  it("全新目录没有旧数据时，不建 backup-v1-faces-* 备份目录", () => {
    const hob = makeHob();
    try {
      expect(readdirSync(hob.home).filter((name) => name.startsWith("backup-v1-"))).toEqual([]);
      rmSync(join(hob.home, "system", "faces-migrated.json"), { force: true });
      const result = migrateFaces(hob.home, hob.runtime.store, hob.runtime.faces);
      expect(result).toEqual({ status: "migrated", created: 0, changed: 0 });
      expect(readdirSync(hob.home).filter((name) => name.startsWith("backup-v1-"))).toEqual([]);
    } finally {
      setCustomFaces([]);
      hob.close();
    }
  });
});

describe("标志物写在头像上", () => {
  it("两个助手用同一个自定义头像：改标志物两个一起变", async () => {
    const hob = makeHob();
    try {
      const { runtime } = hob;
      const store = runtime.store;
      const face = runtime.faces.create({ name: "共用", emblem: "旧的", flame: PAINT, createdBy: "hob" });
      const [first, second] = store.assistants().filter((assistant) => !assistant.primary);
      store.saveAssistant({ ...first!, sprite: `${face.id}:blue` });
      store.saveAssistant({ ...second!, sprite: `${face.id}:red` });
      const saved = await updateAssistant(runtime, first!.id, { look: { emblem: "  新写的 " } });
      expect(saved.status).toBe(200);
      expect(faceById(face.id)).toMatchObject({ emblem: "新写的", emblemBy: "user" });
      expect(lookOf(store.assistant(first!.id)!).emblem).toBe("新写的");
      expect(lookOf(store.assistant(second!.id)!).emblem).toBe("新写的");
      // 颜色各是各的
      expect(lookOf(store.assistant(first!.id)!).color).toBe("blue");
      expect(lookOf(store.assistant(second!.id)!).color).toBe("red");
    } finally {
      setCustomFaces([]);
      hob.close();
    }
  });

  it("用预设头像的助手写标志物：新建一个自定义头像、助手改指它，预设不变，别的用这个预设的助手不变", async () => {
    const hob = makeHob();
    try {
      const { runtime } = hob;
      const store = runtime.store;
      const [first, second] = store.assistants().filter((assistant) => !assistant.primary);
      store.saveAssistant({ ...first!, sprite: "page" });
      store.saveAssistant({ ...second!, sprite: "page:green" });
      const before = runtime.faces.list().length;
      const saved = await updateAssistant(runtime, first!.id, { look: { emblem: "自己写的" } });
      expect(saved.status).toBe(200);
      expect(runtime.faces.list()).toHaveLength(before + 1);
      const face = faceById(parseSprite(store.assistant(first!.id)!.sprite)!.face)!;
      expect(face).toMatchObject({ emblem: "自己写的", emblemBy: "user", flame: "page", preset: false });
      expect(parseSprite(store.assistant(first!.id)!.sprite)!.color).toBe("purple");
      // 预设和别的助手都不动
      expect(faceById("page")!.emblem).toBe("一页纸");
      expect(store.assistant(second!.id)!.sprite).toBe("page:green");
      expect(lookOf(store.assistant(second!.id)!)).toMatchObject({ emblem: "一页纸", emblemSource: "prop" });
    } finally {
      setCustomFaces([]);
      hob.close();
    }
  });

  it("删自己做的头像：没人在用的能删，还有人在用的被拒并说清原因", async () => {
    const hob = makeHob();
    try {
      const { runtime } = hob;
      const app = createApp(runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
      const remove = (id: string) => app.request(`/api/faces/${id}`, { method: "DELETE", headers: { cookie } });
      const unused = runtime.faces.create({ name: "没人用", flame: PAINT, createdBy: "hob" });
      const used = runtime.faces.create({ name: "有人用", flame: PAINT2, createdBy: "hob" });
      const base = runtime.store.assistants().find((assistant) => !assistant.primary)!;
      runtime.store.saveAssistant({ ...base, sprite: `${used.id}:blue` });
      const rejected = await remove(used.id);
      expect(rejected.status).toBe(400);
      expect(((await rejected.json()) as { error: string }).error).toContain("仍有 1 个助手使用此头像");
      expect(faceById(used.id)).toBeTruthy();
      expect((await remove(unused.id)).status).toBe(200);
      expect(faceById(unused.id)).toBeUndefined();
      expect((await remove("f-nope1x")).status).toBe(404);
    } finally {
      setCustomFaces([]);
      hob.close();
    }
  });
});

describe("头像和自画的那件东西", () => {
  it("校验自画的那件东西还是同一套规则（头像里的 flame 用它校验）", () => {
    expect(validateCustomProp(PAINT).ok).toBe(true);
    expect(faceSprite("page", "purple")).toBe("page");
  });
});
