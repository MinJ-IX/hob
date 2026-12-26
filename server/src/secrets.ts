// 密钥只写不读回界面。存在数据库里（system/secrets.json），是密文，见 storage-seal.ts。
import { userDb } from "./db.ts";
import { MAX_SECRETS_BYTES } from "./oauth-policy.ts";

export type Secrets = Record<string, string>;

const SECRETS = "system/secrets.json";

export function readSecrets(home: string): Secrets {
  const stored = userDb(home).read<unknown>(SECRETS, {});
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
    throw new Error("存着的密钥格式无效，已中止操作。");
  }
  const out: Secrets = {};
  for (const [key, value] of Object.entries(stored)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

/** 一次写入多个密钥，一起成功或一起不算（value 为空字符串 = 删掉）。 */
export function writeSecretsBatch(home: string, updates: Record<string, string>): void {
  const all = readSecrets(home);
  for (const [key, value] of Object.entries(updates)) {
    if (value) all[key] = value;
    else delete all[key];
  }
  if (Buffer.byteLength(JSON.stringify(all), "utf8") > MAX_SECRETS_BYTES) throw new Error(`密钥总大小超过上限（${MAX_SECRETS_BYTES} 字节），没有保存。`);
  userDb(home).write(SECRETS, all);
}

/** 写一个密钥（value 为空字符串 = 删掉）。 */
export function writeSecret(home: string, key: string, value: string): void {
  writeSecretsBatch(home, { [key]: value });
}
