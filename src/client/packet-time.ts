import type { YGOProStocBase } from 'ygopro-msg-encode';

/** Emitted only for writes that requested a timestamp. The caller supplies
 * an opaque timing handle, so packet copies do not affect correlation. */
export class OnClientSend {
  readonly sentAtMs = performance.now();

  constructor(
    readonly packet: YGOProStocBase,
    readonly timing: object,
  ) {}
}
