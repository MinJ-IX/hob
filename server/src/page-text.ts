// 取一个网页的文字：助手的读网页工具、动态的巡查都从这里走。网页是别人写的，多大、多绕都有，所以限大小、限时。
import { assertTextContentType, extractTitle, fetchUrlOrThrow, htmlToText, isHtmlContentType } from "@juicesharp/rpiv-web-tools/providers/fetch-helpers.ts";
import type { FetchResponse } from "@juicesharp/rpiv-web-tools/providers/types.ts";
import { readText, timed } from "./bounds.ts";

const MAX_BYTES = 5 * 1024 * 1024;
const READ_MS = 1000;

/** raw 是照原样给，不把 HTML 变成文字。 */
export async function fetchPage(url: string, raw: boolean, signal?: AbortSignal): Promise<FetchResponse> {
  const response = await fetchUrlOrThrow(url, signal), contentType = response.headers.get("content-type") ?? "";
  assertTextContentType(contentType);
  const body = await readText(response, MAX_BYTES);
  return {
    ...(raw || !isHtmlContentType(contentType) ? { text: body } : timed(READ_MS, () => ({ text: htmlToText(body), title: extractTitle(body) }))),
    ...(contentType ? { contentType } : {}),
  };
}
