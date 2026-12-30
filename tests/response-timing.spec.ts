import { Subject } from 'rxjs';
import * as P from 'ygopro-msg-encode';
import { Client, OnClientSend } from '../src/client';
import { ProtoMiddlewareDispatcher } from 'nfkit';
import {
  DefaultHostinfo,
  DuelRecord,
  DuelStage,
  Room,
  ResponseTimingService,
} from '../src/room';

class WireClient extends Client {
  incoming = new Subject<Buffer>();
  lastPacket?: P.YGOProCtosBase;
  hold?: Promise<void>;
  protected _receive() {
    return this.incoming;
  }
  protected async _send() {
    await this.hold;
  }
  receive(msg: P.YGOProCtosBase) {
    this.incoming.next(Buffer.from(msg.toFullPayload()));
    return this.lastPacket;
  }
}

async function fixture(limit = 240, tag = false, swapped = false) {
  const ctx: any = Object.assign(
    new ProtoMiddlewareDispatcher<[Client]>({
      acceptResult: () => true,
      errorHandler: (e) => {
        throw e;
      },
    }),
    {
      createLogger: () => ({ debug: jest.fn(), warn: jest.fn() }),
      config: { getInt: () => 0, getBoolean: () => false },
    },
  );
  await new ResponseTimingService(ctx).init();
  const notifications: OnClientSend[] = [];
  ctx.middleware(OnClientSend, async (e, _c, next) => {
    notifications.push(e);
    return next();
  });
  const room = new Room(
    ctx,
    'timing',
    {},
    { ...DefaultHostinfo, mode: tag ? 2 : 0, time_limit: limit },
  );
  function seat(pos: number) {
    const client = new WireClient(ctx);
    client.pos = pos;
    client.init().receive$.subscribe((msg) => (client.lastPacket = msg));
    room.players[pos] = client;
    return client;
  }
  for (let i = 0; i < (tag ? 4 : 2); i++) seat(i);
  room.duelStage = DuelStage.Dueling;
  room.isPosSwapped = swapped;
  const record = new DuelRecord([], [], swapped);
  room.duelRecords = [record];
  const internal = room as any;
  internal.angelus = { setResponse: jest.fn(), advance: async function* () {} };
  internal.resetResponseRequestState();
  const prompt = new P.YGOProMsgSelectYesNo().fromPartial({
    player: 0,
    desc: 42,
  });
  const choose = async (player = 0) => {
    prompt.player = player;
    await room.dispatchGameMsg(prompt, { route: true });
    await jest.advanceTimersByTimeAsync(0);
  };
  const operator = () => room.responsePlayer as WireClient;
  const confirm = async (client = operator()) =>
    internal.onTimeConfirm(
      client,
      client.receive(new P.YGOProCtosTimeConfirm()),
    );
  const input = (value = 7) =>
    new P.YGOProCtosResponse().fromPartial({ response: Uint8Array.of(value) });
  const respond = async (client = operator()) =>
    internal.onResponse(client, client.receive(input()));
  const retry = async () => {
    await room.dispatchGameMsg(new P.YGOProMsgRetry(), { route: true });
    await jest.advanceTimersByTimeAsync(0);
  };
  const reconnect = async () => {
    const client = seat(operator().pos);
    await client.send(
      new P.YGOProStocGameMsg().fromPartial({
        msg: room.lastResponseRequestMsg!,
      }),
      false,
      room.responseTiming,
    );
    await room.setResponseTimer(room.responsePos!);
    await jest.advanceTimersByTimeAsync(0);
  };
  return {
    room,
    internal,
    record,
    notifications,
    choose,
    operator,
    confirm,
    input,
    respond,
    retry,
    reconnect,
    prompt,
  };
}

const tick = (ms: number) => jest.advanceTimersByTimeAsync(ms);
beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

test.each([
  [240, 80, 80],
  [240, 0, 0],
  [240, null, null],
  [0, 80, null],
])('time limit %s, confirm at %s', async (limit, at, expected) => {
  const f = await fixture(limit);
  await f.choose();
  if (at != null) {
    await tick(at);
    await f.confirm();
  }
  await tick(500 - (at ?? 0));
  await f.respond();
  expect(f.record.responses).toEqual([
    {
      pos: 0,
      response: Buffer.from([7]),
      timeConfirmMs: expected,
      responseMs: 500,
    },
  ]);
  expect(f.notifications).toHaveLength(1);
});

test.each([true, false])(
  'reconnect twice, already confirmed: %s',
  async (early) => {
    const f = await fixture();
    await f.choose();
    await tick(80);
    if (early) await f.confirm();
    await tick(2000);
    await f.reconnect();
    await tick(2000);
    await f.reconnect();
    await tick(420);
    await f.confirm();
    await tick(500);
    await f.respond();
    expect(f.record.responses[0]).toMatchObject({
      timeConfirmMs: early ? 80 : 4500,
      responseMs: 5000,
    });
  },
);

test.each([true, false])(
  'retry excludes processing time, final confirmation: %s',
  async (confirmed) => {
    const f = await fixture();
    await f.choose();
    for (const [confirm, total] of [
      [100, 500],
      [60, 300],
    ]) {
      await tick(confirm);
      await f.confirm();
      await tick(total - confirm);
      await f.respond();
      await tick(150);
      await f.retry();
      expect(f.record.responses).toEqual([]);
      expect(f.room.lastResponseRequestMsg).toBe(f.prompt);
    }
    await tick(80);
    if (confirmed) await f.confirm();
    await tick(100);
    await f.reconnect();
    await tick(220);
    await f.respond();
    expect(f.record.responses).toEqual([
      {
        pos: 0,
        response: Buffer.from([7]),
        timeConfirmMs: confirmed ? 880 : null,
        responseMs: 1200,
      },
    ]);
  },
);

test('only an actual write starts timing, and neither input queue wait counts', async () => {
  const f = await fixture();
  const c = f.room.players[0] as WireClient;
  let release: () => void;
  c.hold = new Promise((resolve) => (release = resolve));
  await c.send(new P.YGOProStocDuelStart());
  await f.choose();
  await tick(260);
  expect(f.notifications).toHaveLength(0);
  release!();
  await tick(0);
  expect(f.notifications[0].sentAtMs).toBe(260);
  await tick(80);
  const ack = c.receive(new P.YGOProCtosTimeConfirm());
  await tick(120);
  await f.internal.onTimeConfirm(c, ack);
  await tick(300);
  const answer = c.receive(f.input());
  await tick(100);
  await f.internal.onResponse(c, answer);
  expect(f.record.responses[0]).toMatchObject({
    timeConfirmMs: 80,
    responseMs: 500,
  });
});

test.each([
  [false, true, 1, 0, 1],
  [true, true, 1, 0, 2],
  [true, true, 3, 0, 3],
  [true, true, 1, 1, 1],
  [true, true, 2, 1, 0],
] as const)(
  'tag=%s swap=%s turn=%i side=%i uses absolute seat %i',
  async (tag, swap, turn, side, pos) => {
    const f = await fixture(240, tag, swap);
    f.room.turnCount = turn;
    await f.choose(side);
    const op = f.operator();
    const other = f.room.players[pos ^ 1] as WireClient;
    await f.confirm(other);
    await f.respond(other);
    await f.internal.onResponse(
      op,
      new P.YGOProCtosResponse().fromPartial({ response: new Uint8Array() }),
    );
    expect(f.record.responses).toHaveLength(0);
    await tick(40);
    await f.confirm();
    await tick(10);
    await f.confirm();
    await f.respond();
    await f.internal.onResponse(op, f.input());
    expect(f.record.responses).toHaveLength(1);
    expect(f.record.responses[0]).toMatchObject({
      pos,
      timeConfirmMs: 40,
      responseMs: 50,
    });
  },
);

test('Undo discards the abandoned attempt and starts at the restored prompt write', async () => {
  const f = await fixture();
  await f.choose();
  await tick(30);
  await f.confirm();
  await tick(300);
  f.room.restoreChoice(f.prompt);
  await tick(100);
  await f.reconnect();
  await tick(200);
  await f.respond();
  expect(f.record.responses[0]).toMatchObject({
    responseMs: 200,
    timeConfirmMs: null,
  });
});
