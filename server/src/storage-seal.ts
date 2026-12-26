// 数据库里密钥类内容的加密：AES-256-GCM。主密钥来自环境变量 HOB_MASTER_KEY，没配就在 system/master-key 里生成一把。
// 主密钥不进数据库、不进备份（备份导出的是明文，由备份自己的密码加密）。
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostEnv } from "./user-context.ts";

const PREFIX = "enc1:";

export interface Sealer {
  /** 明文 JSON → 一个 JSON 字符串（"enc1:…"） */
  seal(json: string): string;
  /** 反过来；没加密过的原样返回 */
  open(data: string): string;
}

/** 环境变量里给的主密钥：64 位十六进制就是它本身，别的文字取哈希。 */
export function envMasterKey(env: NodeJS.ProcessEnv = hostEnv): Buffer | undefined {
  const text = env.HOB_MASTER_KEY?.trim();
  if (!text) return undefined;
  return /^[a-f0-9]{64}$/i.test(text) ? Buffer.from(text, "hex") : createHash("sha256").update(text).digest();
}

function loadKey(home: string, create: boolean): Buffer {
  const fromEnv = envMasterKey();
  if (fromEnv) return fromEnv;
  const file = join(home, "system", "master-key");
  const read = (): Buffer => {
    const text = readFileSync(file, "utf8").trim();
    if (!/^[a-f0-9]{64}$/i.test(text)) throw new Error(`主密钥文件 ${file} 的内容不对。从备份里找回原来的文件，不要重新生成：换了主密钥，已存的密钥就解不开了。`);
    return Buffer.from(text, "hex");
  };
  try {
    return read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (!create) throw new Error(`主密钥文件 ${file} 不见了，已存的密钥解不开。找回这个文件，或者把当初的主密钥放进环境变量 HOB_MASTER_KEY。`);
  }
  mkdirSync(join(home, "system"), { recursive: true });
  try {
    writeFileSync(file, `${randomBytes(32).toString("hex")}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return read();
}

export function sealer(home: string): Sealer {
  let key: Buffer | undefined;
  return {
    seal(json) {
      key ??= loadKey(home, true);
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      const body = Buffer.concat([cipher.update(json, "utf8"), cipher.final()]);
      return JSON.stringify(PREFIX + Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64"));
    },
    open(data) {
      if (!data.startsWith(`"${PREFIX}`)) return data;
      key ??= loadKey(home, false);
      const raw = Buffer.from((JSON.parse(data) as string).slice(PREFIX.length), "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      try {
        return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
      } catch {
        throw new Error("主密钥和加密时用的不是同一把，解不开。检查环境变量 HOB_MASTER_KEY 或 system/master-key。");
      }
    },
  };
}
