import type { YGOProMsgResponseBase } from 'ygopro-msg-encode';
import type { Context } from '../app';
import { OnClientSend } from '../client';
import type { TimedResponse } from './duel-record';

export class ResponseTimingService {
  constructor(private ctx: Context) {}

  async init() {
    this.ctx.middleware(OnClientSend, async (event, _client, next) => {
      if (event.timing instanceof ResponseTiming)
        event.timing.start(event.sentAtMs);
      return next();
    });
  }
}

export class ResponseTiming {
  private sentAtMs?: number;
  private confirmMs: number | null = null;

  constructor(
    readonly choice: YGOProMsgResponseBase,
    private readonly failedMs = 0,
  ) {}

  start(sentAtMs: number) {
    // A reconnect can resend this prompt, including after a Retry.
    this.sentAtMs ??= sentAtMs;
  }

  private elapsed(atMs: number) {
    // Automatic recovery can dispatch an input without a transport write.
    const delta =
      this.sentAtMs == null ? 0 : Math.max(0, Math.floor(atMs - this.sentAtMs));
    return Math.min(0xffffffff, this.failedMs + delta);
  }

  confirm(atMs: number) {
    if (this.sentAtMs != null && atMs >= this.sentAtMs)
      this.confirmMs ??= Math.min(0xfffffffe, this.elapsed(atMs));
  }

  finish(pos: number, response: Buffer, atMs: number): TimedResponse {
    return {
      pos,
      response,
      timeConfirmMs: this.confirmMs,
      responseMs: this.elapsed(atMs),
    };
  }
}
