import { YGOProCtosResponse } from 'ygopro-msg-encode';
import { Reconnect } from '../src/feats';
import { OnRoomSelectTp, OnRoomSidingStart } from '../src/room';
import { YGOProCtosDisconnect } from '../src/utility';
import { randomRoomFixture } from './random-room-fixture';

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
});
afterEach(() => {
  jest.useRealTimers();
});

async function waiting() {
  const { ctx, room, players, random, wait } = randomRoomFixture([
    'ENABLE_RECONNECT',
  ]);
  const reconnect = new Reconnect(ctx);
  await reconnect.init();
  await wait.init();
  await random.init();
  const register = jest
    .spyOn(reconnect as any, 'registerDisconnect')
    .mockResolvedValue(undefined);
  const punish = jest
    .spyOn(random as any, 'punishPlayer')
    .mockResolvedValue(undefined);
  ctx.middleware(YGOProCtosDisconnect, async (_, client, next) => {
    await room.removePlayer(client);
    return next();
  });
  room.waitForPlayerPos = 0;
  room.lastActiveTime = new Date();
  const disconnect = async (index: number) => {
    players[index].disconnected = new Date();
    await ctx.dispatch(new YGOProCtosDisconnect(), players[index]);
  };
  return { ctx, room, players, register, punish, disconnect };
}

test('the warned opponent may leave without reconnect or a flee penalty even after finalization', async () => {
  const { ctx, room, players, register, punish, disconnect } = await waiting();
  await jest.advanceTimersByTimeAsync(69000);
  expect(room.waitForPlayerHangWarnElapsed).toBeUndefined();
  await jest.advanceTimersByTimeAsync(1000);
  expect(room.waitForPlayerHangWarnElapsed).toBe(70);
  expect(players[1].sendChat).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(10000);
  expect(room.waitForPlayerHangWarnElapsed).toBe(80);
  await disconnect(1);
  expect(register).not.toHaveBeenCalled();
  expect(room.finalizing).toBe(true);
  expect(room.score[1]).toBe(-9);
  expect(room.waitForPlayerHangWarnElapsed).toBeUndefined();
  expect(punish).not.toHaveBeenCalled();
  await ctx.aragami.destroy();
});

test.each(['before', 'waiting player', 'resumed', 'changed', 'siding'])(
  'no AFK grace for %s',
  async (reason) => {
    const { ctx, room, players, register, disconnect } = await waiting();
    await jest.advanceTimersByTimeAsync(reason === 'before' ? 69000 : 70000);
    if (reason === 'resumed')
      await ctx.dispatch(new YGOProCtosResponse(), players[0]);
    if (reason === 'changed')
      await ctx.dispatch(new OnRoomSelectTp(room, players[1]), players[1]);
    if (reason === 'siding')
      await ctx.dispatch(new OnRoomSidingStart(room), players[0]);
    await disconnect(reason === 'waiting player' ? 0 : 1);
    expect(register).toHaveBeenCalledTimes(1);
    await ctx.aragami.destroy();
  },
);

test('recovery leaves unrelated abuse grace intact and a real timeout still punishes the idle player', async () => {
  const { ctx, room, players, punish } = await waiting();
  players[1].fleeFree = true;
  await jest.advanceTimersByTimeAsync(70000);
  await ctx.dispatch(new YGOProCtosResponse(), players[0]);
  expect(room.waitForPlayerHangWarnElapsed).toBeUndefined();
  expect(players[1].fleeFree).toBe(true);
  await jest.advanceTimersByTimeAsync(90000);
  expect(punish).toHaveBeenCalledWith(players[0], 'AFK');
  expect(players[0].disconnect).toHaveBeenCalledTimes(1);
  expect(room.waitForPlayerHangWarnElapsed).toBeUndefined();
  await ctx.aragami.destroy();
});
