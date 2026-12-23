import YGOProDeck from 'ygopro-deck-encode';
import { YGOProMsgMatchKill, YGOProMsgWin } from 'ygopro-msg-encode';
import { HidePlayerNameProvider, OnClientWaitTimeout } from '../src/feats';
import { MycardService } from '../src/feats/mycard';
import { LegacyApiService, LegacyRoomIdService } from '../src/legacy-api';
import {
  DefaultHostinfo,
  DuelRecord,
  DuelStage,
  OnRoomFinalize,
  OnRoomGameStart,
  OnRoomWin,
  Room,
  RoomLeavePlayerReason,
  RoomManager,
} from '../src/room';
import { ReplayEncodeService } from '../src/replay';

function makeCtx(overrides: Record<string, string> = {}) {
  const posted: URLSearchParams[] = [];
  const requested: any[] = [];
  const configValues: Record<string, string> = {
    MYCARD_ARENA_POST_SCORE: 'https://score.example',
    MYCARD_ARENA_ACCESS_KEY: 'key',
    MYCARD_ARENA_MATCH_API_URL: 'https://match.example',
    MYCARD_ARENA_MATCH_API_ACCESS_KEY: 'ak',
    MYCARD_ENABLED: '1',
    ...overrides,
  };
  const replayEncodeService = {
    encodePayload: jest.fn(async () => Buffer.from('encoded-replay')),
  };
  return {
    posted,
    requested,
    createLogger: () => ({
      warn: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
    }),
    config: {
      getBoolean: (key: string) => configValues[key] === '1',
      getString: (key: string) => configValues[key] || '',
      getInt: () => 0,
    },
    http: {
      post: jest.fn(async (_url, body: URLSearchParams) => {
        posted.push(body);
        return { status: 200, statusText: 'OK', data: {} };
      }),
      request: jest.fn(async (request) => {
        requested.push(request);
        return { data: {} };
      }),
    },
    replayEncodeService,
    get: (factory: () => unknown) => {
      if (factory() === ReplayEncodeService) {
        return replayEncodeService;
      }
      return {
        allRooms: () => [],
        getHostinfo: () => ({}),
        registerTick: jest.fn(),
        enabled: false,
      };
    },
    middleware: jest.fn(),
  } as any;
}

function makeDuelRecord(winPosition?: number) {
  const record = new DuelRecord(
    [],
    ['Alice', 'Bob'].map((name) => ({ name, deck: new YGOProDeck() })),
    false,
  );
  record.winPosition = winPosition;
  return record;
}

function makeArenaRoom(duelRecords: any[] = []) {
  return {
    name: 'M#room',
    mycardArena: 'athletic',
    mycardArenaStartTime: 'start',
    playingPlayers: [
      { pos: 0, name: 'Alice', name_vpass: 'Alice$vp' },
      { pos: 1, name: 'Bob', name_vpass: 'Bob$vp' },
    ],
    duelRecords,
    score: [0, 0],
    getDuelPos: (player: any) => player.pos,
    isTag: false,
    hostinfo: {},
  };
}

describe('srvpro match scores', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  async function fixture(overrides: Record<string, string> = {}) {
    const ctx = makeCtx(overrides);
    const room = new Room(ctx, 'arena', {}, { ...DefaultHostinfo, mode: 1 });
    room.mycardArena = 'athletic';
    room.duelStage = DuelStage.Dueling;
    room.players = makeArenaRoom().playingPlayers.map((player) => ({
      ...player,
      send: jest.fn(),
      sendChat: jest.fn(),
      disconnect: jest.fn(),
    })) as any;
    const record = makeDuelRecord();
    room.duelRecords.push(record);
    ctx.replayEncodeService.prefetch = jest.fn();
    ctx.replayEncodeService.encodePacket = jest.fn(async () => ({}));
    const handlers = new Map();
    ctx.middleware.mockImplementation((type, handler) =>
      handlers.set(type, handler),
    );
    const wins: OnRoomWin[] = [];
    const scores: number[][] = [];
    ctx.dispatch = async (event, client) => {
      if (event instanceof OnRoomWin) wins.push(event);
      if (event instanceof OnRoomFinalize) scores.push(room.score);
      await handlers.get(event.constructor)?.(event, client, async () => event);
      return event;
    };
    await new MycardService(ctx).init();

    async function play(player: number, matchKill = false) {
      const messages = matchKill ? [new YGOProMsgMatchKill()] : [];
      room.attachAngelus({
        active: true,
        finish: async () => ({}),
        async *advance() {
          for (const message of [
            ...messages,
            new YGOProMsgWin().fromPartial({ player, type: 0 }),
          ]) {
            yield { message, raw: Buffer.alloc(0) };
          }
        },
      } as any);
      await (room as any).advance();
    }

    function checkScore(a: number, b: number) {
      expect(scores).toEqual([[a, b]]);
      expect(ctx.posted).toHaveLength(1);
      const form = ctx.posted[0];
      expect(form.get('userscoreA')).toBe(String(a));
      expect(form.get('userscoreB')).toBe(String(b));
      return form;
    }
    return { ctx, room, record, wins, play, checkScore };
  }

  test.each([
    ['entertain', '0', false, -5, -5],
    ['athletic', '0', false, -9, -5],
    ['entertain', '1', false, -9, 0],
    ['athletic', '1', false, -9, 0],
    ['athletic', '1', true, -5, -5],
    ['athletic', '0', true, -5, -5],
  ] as const)(
    'ready timeout in %s, punish=%s, free=%s',
    async (mode, punish, free, a, b) => {
      const { ctx, room } = await fixture({
        MYCARD_ARENA_PUNISH_QUIT_BEFORE_MATCH: punish,
      });
      room.mycardArena = mode;
      room.duelStage = DuelStage.Begin;
      room.duelRecords = [];
      const [alice, bob] = room.playingPlayers;
      alice.mycardArenaQuitFree = free;
      bob.deck = new YGOProDeck();
      const event = new OnClientWaitTimeout(room, alice, 'ready');
      await ctx.dispatch(event, alice);
      await ctx.dispatch(event, alice);
      expect(room.finalizing).toBe(true);
      expect(alice.disconnect).toHaveBeenCalledTimes(1);
      expect(bob.disconnect).toHaveBeenCalledTimes(1);
      expect(ctx.posted).toHaveLength(1);
      expect(Object.fromEntries(ctx.posted[0])).toMatchObject({
        usernameA: 'Alice',
        usernameB: 'Bob',
        userscoreA: String(a),
        userscoreB: String(b),
        userdeckA: '',
        userdeckB: '',
        userdeckAHistory: '[]',
        userdeckBHistory: '[]',
        first: '[]',
      });
      expect(ctx.posted[0].has('wins')).toBe(false);
    },
  );

  test('score post retries one immutable form and stops on success', async () => {
    const { ctx, room } = await fixture();
    ctx.http.post
      .mockRejectedValueOnce(new Error('network'))
      .mockRejectedValueOnce({ response: { status: 400 } });
    await room.finalize();
    const calls = ctx.http.post.mock.calls;
    const [, form, options] = calls[0];
    expect(options.validateStatus(399)).toBe(true);
    expect(options.validateStatus(400)).toBe(false);
    await jest.advanceTimersByTimeAsync(99);
    expect(calls).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(200);
    expect(calls).toHaveLength(3);
    expect(calls.every(([, body]) => body === form)).toBe(true);
    expect(form.get('nonce')).toBeTruthy();
    await jest.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(3);
  });

  test('ten failed posts take exactly nine exponential waits', async () => {
    const { ctx, room } = await fixture();
    const start = Date.now();
    const times: number[] = [];
    ctx.http.post.mockImplementation(async () => {
      times.push(Date.now() - start);
      throw new Error('offline');
    });
    await room.finalize();
    expect(times).toEqual([0]);
    await jest.advanceTimersByTimeAsync(100000);
    expect(times).toEqual([
      0, 100, 300, 700, 1500, 3100, 6300, 12700, 25500, 51100,
    ]);
  });

  test.each([0, 1, 2])(
    'arena names, observers and first start in mode %i',
    async (mode) => {
      const { ctx, room } = await fixture();
      ctx.config.getInt = () => mode;
      ctx.get = () => ({ findByName: () => room });
      room.hidePlayerNames = true;
      room.duelStage = DuelStage.Begin;
      room.duelRecords = [];
      const [alice, bob] = room.playingPlayers;
      const observer: any = { pos: 7, roomName: room.name, send: jest.fn() };
      room.watchers.add(observer);
      for (const p of [alice, bob]) {
        p.roomName = room.name;
        p.prepareEnterPacket = jest.fn(() => ({
          name: p.name,
          pos: p.pos,
        })) as any;
      }
      const mask = new HidePlayerNameProvider(ctx);
      await mask.init();
      expect(mask.getHidPlayerName(alice, alice)).toBe('Alice');
      expect(mask.getHidPlayerName(alice, bob)).toBe(
        mode ? 'Player 1' : 'Alice',
      );
      expect(mask.getHidPlayerName(bob, observer)).toBe(
        mode ? 'Player 2' : 'Bob',
      );
      room.duelStage = DuelStage.Finger;
      await ctx.dispatch(new OnRoomGameStart(room), alice);
      expect(observer.send).toHaveBeenCalledTimes(mode === 1 ? 2 : 0);
      expect(mask.getHidPlayerName(alice, bob)).toBe(
        mode === 2 ? 'Player 1' : 'Alice',
      );
    },
  );

  test.each([
    { swapped: false, priorLoss: false, a: 99, b: 0 },
    { swapped: false, priorLoss: true, a: 99, b: 1 },
    { swapped: true, priorLoss: false, a: 0, b: 99 },
  ])(
    'MATCH_KILL posts $a:$b and ends once',
    async ({ swapped, priorLoss, a, b }) => {
      const { room, record, play, wins, checkScore } = await fixture();
      room.isPosSwapped = record.isSwapped = swapped;
      if (priorLoss) room.duelRecords.unshift(makeDuelRecord(1));
      await play(0, true);
      await room.win({ player: 1, type: 0 });
      expect(wins).toHaveLength(1);
      expect(wins[0].winMatch).toBe(true);
      expect(record.winPosition).toBe(swapped ? 1 : 0);
      const form = checkScore(a, b);
      expect(JSON.parse(form.get('wins'))).toEqual(
        priorLoss ? ['Bob', 'Alice'] : [swapped ? 'Bob' : 'Alice'],
      );
    },
  );

  test('a draw cannot claim a match kill or carry it into the next duel', async () => {
    const { room, play } = await fixture();
    await play(2, true);
    expect(room.duelStage).toBe(DuelStage.Siding);
    room.resetDuelState();
    room.duelStage = DuelStage.Dueling;
    room.duelRecords.push(makeDuelRecord());
    await play(0);
    expect(room.score).toEqual([1, 0]);
    expect(room.finalizing).toBe(false);
  });

  test('ordinary match wins keep their scores', async () => {
    const { room, play, checkScore } = await fixture();
    room.duelRecords.unshift(makeDuelRecord(0));
    await play(0);
    checkScore(2, 0);
  });

  test('a disconnect still posts the quit penalty', async () => {
    const { room, checkScore } = await fixture();
    await room.removePlayer(room.players[1]);
    checkScore(1, -9);
  });

  test('a forced win in siding still posts the overtime penalty', async () => {
    const { room, record, checkScore } = await fixture();
    room.duelStage = DuelStage.Siding;
    record.winPosition = 0;
    await room.win({ player: 0, type: 0x11 }, { forceWinMatch: -1 });
    checkScore(1, -1);
  });

  function adminApi(ctx: any, room: Room) {
    const get = ctx.get;
    ctx.get = (factory) => {
      if (factory() === RoomManager)
        return {
          allRooms: () => [room],
          findByName: (name) => (name === room.name ? room : undefined),
        };
      if (factory() === LegacyRoomIdService)
        return {
          findRoomNameByRoomId: (id) =>
            id === '1234567' ? room.name : undefined,
        };
      return get(factory);
    };
    ctx.router = { get: jest.fn() };
    ctx.legacyApiAuth = { auth: async () => true };
    new LegacyApiService(ctx);
    const [, message] = ctx.router.get.mock.calls.find(
      ([path]) => path === '/api/message',
    );
    return (query: Record<string, string>) => message({ query });
  }

  test.each([
    { kick: 'arena' },
    { kick: '1234567' },
    { kick: 'all' },
    { reboot: '1' },
  ])('admin %j clears scores, preserving completed games', async (query) => {
    const { ctx, room, record, wins, checkScore } = await fixture();
    record.winPosition = 0;
    room.duelStage = DuelStage.Siding;
    room.mycardArenaScoreHandled = true;
    room.mycardArenaScores = { Alice$vp: 1, Bob$vp: -9 };
    const request = adminApi(ctx, room);
    await request(query);
    await request(query);
    expect(wins).toHaveLength(0);
    const form = checkScore(0, 0);
    expect(JSON.parse(form.get('wins'))).toEqual(['Alice']);
    expect(JSON.parse(form.get('replays'))).toHaveLength(1);
  });

  test('kicking an active duel clears both scores without inventing a win', async () => {
    const { ctx, room, checkScore } = await fixture();
    room.duelRecords.unshift(makeDuelRecord(0), makeDuelRecord(1));
    await adminApi(ctx, room)({ kick: 'all' });
    const form = checkScore(0, 0);
    expect(JSON.parse(form.get('wins'))).toEqual(['Alice', 'Bob']);
  });

  test('an in-flight settlement cannot overwrite an admin reset', async () => {
    const { room, record, wins, checkScore } = await fixture();
    const pendingWin = room.win({ player: 0, type: 0 }, { matchKill: true });
    await room.finalize(true, { resetScore: true });
    await pendingWin;
    expect(record.winPosition).toBeUndefined();
    expect(wins).toHaveLength(0);
    expect(room.score).toEqual([0, 0]);
    checkScore(0, 0);
  });

  test('a pre-match kick preserves a previously handled penalty', async () => {
    const { ctx, room } = await fixture();
    room.duelStage = DuelStage.Begin;
    room.duelRecords = [];
    room.mycardArenaScoreHandled = true;
    room.mycardArenaScores = { Alice$vp: 0, Bob$vp: -9 };
    await adminApi(ctx, room)({ kick: 'arena' });
    expect(ctx.posted[0].get('userscoreB')).toBe('-9');
  });
});

describe('MycardService score post', () => {
  test('uses YGOProDeck.toYdkString for score deck fields', async () => {
    const ctx = makeCtx();
    const service = new MycardService(ctx);
    const deckA = new YGOProDeck({ main: [1, 2], extra: [3], side: [4] });
    const deckB = new YGOProDeck({ main: [5], extra: [], side: [] });
    const deckA2 = new YGOProDeck({ main: [1, 2, 6], extra: [3], side: [] });
    const deckB2 = new YGOProDeck({ main: [5, 7], extra: [], side: [] });
    const room: any = {
      name: 'M#room',
      mycardArena: 'athletic',
      mycardArenaStartTime: 'start',
      playingPlayers: [
        { pos: 0, name: 'Alice', name_vpass: 'Alice', deck: deckA },
        { pos: 1, name: 'Bob', name_vpass: 'Bob', deck: deckB },
      ],
      duelRecords: [],
      score: [0, 0],
      getDuelPos: (player: any) => player.pos,
      isTag: false,
      hostinfo: {},
    };

    (service as any).rememberArenaGameDecks(room);
    room.playingPlayers[0].deck = deckA2;
    room.playingPlayers[1].deck = deckB2;
    (service as any).rememberArenaGameDecks(room);
    const snapshot = await (service as any).createArenaScoreSnapshot(room);
    await (service as any).postScoreSnapshot(snapshot);

    expect(ctx.posted).toHaveLength(1);
    expect(ctx.posted[0].get('userdeckA')).toBe(deckA.toYdkString());
    expect(ctx.posted[0].get('userdeckB')).toBe(deckB.toYdkString());
    expect(ctx.posted[0].get('userdeckAHistory')).toBe(
      JSON.stringify([deckA.toYdkString(), deckA2.toYdkString()]),
    );
  });

  test('posts room-start match api with srvpro fields', async () => {
    const ctx = makeCtx({
      MYCARD_ARENA_MATCH_API_ENABLED: '1',
    });
    const service = new MycardService(ctx);
    const room: any = {
      name: 'M#room',
      mycardArena: 'athletic',
      mycardArenaStartTime: '2026-04-21T12:00:00+08:00',
      playingPlayers: [
        { pos: 0, name: 'Alice' },
        { pos: 1, name: 'Bob' },
      ],
    };

    await (service as any).postArenaRoomStart(room);

    expect(ctx.requested).toHaveLength(1);
    expect(ctx.requested[0]).toMatchObject({
      method: 'POST',
      timeout: 30000,
    });
    const url = new URL(ctx.requested[0].url);
    expect(url.toString()).toBe(
      'https://match.example/room-start?ak=ak&usernameA=Alice&usernameB=Bob&roomname=M%23room&starttime=2026-04-21T12%3A00%3A00%2B08%3A00&arena=athletic',
    );
  });

  test('preserves handled arena penalty scores in score post', async () => {
    const ctx = makeCtx({
      MYCARD_ARENA_PUNISH_QUIT_BEFORE_MATCH: '1',
    });
    const service = new MycardService(ctx);
    const room: any = {
      name: 'M#room',
      mycardArena: 'athletic',
      duelStage: DuelStage.Begin,
      playingPlayers: [
        { pos: 0, name: 'Alice', name_vpass: 'Alice' },
        { pos: 1, name: 'Bob', name_vpass: 'Bob' },
      ],
      duelRecords: [],
      score: [0, 0],
      getDuelPos: (player: any) => player.pos,
      finalize: jest.fn(),
    };

    (service as any).ensureArenaScoreState(room);
    (service as any).handleArenaPlayerLeave(
      {
        room,
        reason: RoomLeavePlayerReason.Disconnect,
        bySystem: false,
      },
      room.playingPlayers[0],
    );
    const snapshot = await (service as any).createArenaScoreSnapshot(room);
    await (service as any).postScoreSnapshot(snapshot);

    expect(ctx.posted[0].get('userscoreA')).toBe('-9');
    expect(ctx.posted[0].get('userscoreB')).toBe('0');
  });

  test('posts wins with names matching username fields and draw entries', async () => {
    const ctx = makeCtx();
    const service = new MycardService(ctx);
    const room = makeArenaRoom([
      makeDuelRecord(0),
      makeDuelRecord(2),
      makeDuelRecord(1),
    ]);

    const snapshot = await (service as any).createArenaScoreSnapshot(room);
    await (service as any).postScoreSnapshot(snapshot);

    const form = ctx.posted[0];
    expect(form.get('usernameA')).toBe('Alice');
    expect(form.get('usernameB')).toBe('Bob');
    expect(JSON.parse(form.get('wins') || '[]')).toEqual([
      form.get('usernameA'),
      '',
      form.get('usernameB'),
    ]);
  });

  test('keeps invalid middle wins as blanks and trims trailing invalid wins', async () => {
    const ctx = makeCtx();
    const service = new MycardService(ctx);
    const room = makeArenaRoom([
      makeDuelRecord(0),
      makeDuelRecord(9),
      makeDuelRecord(1),
      makeDuelRecord(undefined),
    ]);

    const snapshot = await (service as any).createArenaScoreSnapshot(room);
    await (service as any).postScoreSnapshot(snapshot);

    expect(JSON.parse(ctx.posted[0].get('wins') || '[]')).toEqual([
      'Alice',
      '',
      'Bob',
    ]);
  });

  test('does not trim trailing draw wins', async () => {
    const ctx = makeCtx();
    const service = new MycardService(ctx);
    const room = makeArenaRoom([makeDuelRecord(0), makeDuelRecord(2)]);

    const snapshot = await (service as any).createArenaScoreSnapshot(room);
    await (service as any).postScoreSnapshot(snapshot);

    expect(JSON.parse(ctx.posted[0].get('wins') || '[]')).toEqual([
      'Alice',
      '',
    ]);
  });

  test('omits wins when no duel record produces a submitted entry', async () => {
    const ctx = makeCtx();
    const service = new MycardService(ctx);
    const room = makeArenaRoom([makeDuelRecord(undefined), makeDuelRecord(9)]);

    const snapshot = await (service as any).createArenaScoreSnapshot(room);
    await (service as any).postScoreSnapshot(snapshot);

    expect(ctx.posted[0].has('wins')).toBe(false);
  });
});
