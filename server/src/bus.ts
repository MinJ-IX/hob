import type { HobEvent } from "../../shared/types.ts";
import { currentUserContext, runInUserContext } from "./user-context.ts";

/** 进程内事件广播：SSE 订阅者 + 内部关心状态的模块。 */
export class Bus {
  /** 建总线时所在的用户。连接断开这类回调跑在上下文外面，订阅者却可能接着开一轮对话，所以广播前先切回来。 */
  private readonly context = currentUserContext();
  private listeners = new Set<(event: HobEvent) => void>();

  subscribe(listener: (event: HobEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: HobEvent): void {
    runInUserContext(this.context, () => {
      for (const listener of [...this.listeners]) {
        try {
          listener(event);
        } catch {
          // 单个订阅者出错不影响其他订阅者
        }
      }
    });
  }
}
