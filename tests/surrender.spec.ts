import {
  YGOProCtosSurrender,
  YGOProMsgNewTurn,
  YGOProStocTeammateSurrender,
} from 'ygopro-msg-encode';
import { SurrenderConfirmMiddleware } from '../src/feats';
import { CommandsService, KoishiContextService } from '../src/koishi';
import { DuelStage, OnRoomDuelStart } from '../src/room';
import { randomRoomFixture } from './random-room-fixture';

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
});
afterEach(() => {
  jest.useRealTimers();
});

async function fixture(mode = 0, track = false) {
  const { ctx, room, players, random, deps } = randomRoomFixture(
    track ? ['RANDOM_DUEL_RECORD_MATCH_SCORES'] : [],
    mode,
  );
  const [a, b] = players;
  type CommandAction = (args: { session: typeof a }) => Promise<unknown>;
  const commands = new Map<string, CommandAction>();
  const bridge = {
    attachI18n: jest.fn().mockReturnThis(),
    resolveCommandContext: (client) => ({ room, client }),
    instance: {
      command: (name: string) => {
        const names = [name];
        return {
          alias(value: string) {
            names.push(value);
            return this;
          },
          action(fn: CommandAction) {
            for (const key of names) commands.set(key, fn);
          },
        };
      },
    },
  };
  deps.set(KoishiContextService, bridge);
  await new CommandsService(ctx).init();
  await new SurrenderConfirmMiddleware(ctx).init();
  await random.init();
  const win = jest.spyOn(room, 'win').mockResolvedValue(undefined);
  ctx.middleware(YGOProCtosSurrender, async (msg, client, next) => {
    await (room as any).onSurrender(client, msg);
    return next();
  });
  const command = (key = '投降', player = a) =>
    commands.get(key)!({ session: player });
  const button = (player = a) =>
    ctx.dispatch(new YGOProCtosSurrender(), player);
  return { ctx, room, win, a, b, command, button };
}

describe.each(['button', 'command'])('%s eligibility', (entry) => {
  test.each([
    ['first', 1, false],
    ['second', 2, false],
    ['third', 3, true],
    ['M', 1, false],
    ['M tracked', 1, true],
    ['M no database', 1, false],
    ['abuse grace', 1, true],
    ['AFK grace', 1, true],
    ['waiting', 1, false],
    ['disconnected', 1, true],
    ['native', 1, true],
    ['arena', 1, true],
  ] as const)('%s', async (scenario, turn, allowed) => {
    const { ctx, room, win, a, b, command, button } = await fixture(
      0,
      scenario === 'M tracked' || scenario === 'M no database',
    );
    room.turnCount = turn;
    if (scenario.startsWith('M')) room.randomType = 'M';
    if (scenario === 'M tracked') ctx.database = {};
    if (scenario === 'native' || scenario === 'arena')
      room.randomType = undefined;
    if (scenario === 'arena') room.mycardArena = 'athletic';
    if (scenario === 'disconnected') b.disconnected = new Date();
    if (scenario === 'abuse grace') a.fleeFree = true;
    if (scenario === 'AFK grace' || scenario === 'waiting') {
      room.waitForPlayerHangWarnElapsed = 70;
      room.waitForPlayerPos = scenario === 'waiting' ? 0 : 1;
    }
    const send = entry === 'button' ? () => button() : () => command();
    await send();
    if (!allowed) {
      expect(a.sendChat).toHaveBeenCalledWith(
        '#{surrender_denied}',
        expect.any(Number),
      );
      await send();
      expect(win).not.toHaveBeenCalled();
    } else {
      if (entry === 'command') {
        expect(win).not.toHaveBeenCalled();
        expect(a.sendChat).toHaveBeenCalledWith(
          '#{surrender_confirm}',
          expect.any(Number),
        );
        await command('surrender');
      }
      expect(win).toHaveBeenCalledTimes(1);
      expect(win).toHaveBeenCalledWith({ player: 1, type: 0 });
    }
    await ctx.aragami.destroy();
  });
});

test.each(['reconnect', 'activity', 'button'])(
  'a pending request survives lost eligibility: %s',
  async (change) => {
    const { ctx, room, a, b, command, button, win } = await fixture();
    room.turnCount = 1;
    if (change === 'activity') {
      room.waitForPlayerHangWarnElapsed = 70;
      room.waitForPlayerPos = b.pos;
    } else b.disconnected = new Date();
    await command();
    expect(win).not.toHaveBeenCalled();
    b.disconnected = undefined;
    room.waitForPlayerHangWarnElapsed = undefined;
    if (change === 'button') await button();
    else await command('surrender');
    expect(win).toHaveBeenCalledTimes(1);
    expect(a.sendChat).toHaveBeenCalledTimes(1);
    await ctx.aragami.destroy();
  },
);

test('new turns cancel once and a fresh duel cannot reuse confirmation', async () => {
  const { ctx, room, a, command, win } = await fixture();
  room.turnCount = 2;
  await command();
  room.turnCount = 3;
  await command();
  expect(win).not.toHaveBeenCalled();
  await room.dispatchGameMsg(new YGOProMsgNewTurn().fromPartial({ player: 1 }));
  expect(a.sendChat).toHaveBeenLastCalledWith(
    '#{surrender_canceled}',
    expect.any(Number),
  );
  await command();
  await ctx.dispatch(new OnRoomDuelStart(room), a);
  await command();
  expect(win).not.toHaveBeenCalled();
  await command();
  expect(win).toHaveBeenCalledTimes(1);
  await ctx.aragami.destroy();
});

test('first tag request checks permission before asking the teammate', async () => {
  const { ctx, room, a, b, command, button, win } = await fixture(2);
  room.randomType = 'T';
  room.turnCount = 2;
  await command();
  expect(a.send).not.toHaveBeenCalled();
  expect(a.sendChat).toHaveBeenLastCalledWith(
    '#{surrender_denied}',
    expect.any(Number),
  );
  room.turnCount = 3;
  await button();
  expect(b.send).toHaveBeenCalledWith(expect.any(YGOProStocTeammateSurrender));
  await command();
  expect(win).not.toHaveBeenCalled();
  await command('surrender', b);
  expect(win).toHaveBeenCalledTimes(1);
  await ctx.aragami.destroy();
});

test('invalid seats and stages never start confirmation, internal players bypass the gate', async () => {
  const { ctx, room, a, command, button, win } = await fixture();
  room.duelStage = DuelStage.Siding;
  await command();
  room.duelStage = DuelStage.Dueling;
  a.pos = 7;
  await command();
  a.pos = 0;
  a.isInternal = true;
  await button();
  expect(a.sendChat).not.toHaveBeenCalled();
  expect(win).toHaveBeenCalledTimes(1);
  await ctx.aragami.destroy();
});
