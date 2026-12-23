import { YGOProCtosChat } from 'ygopro-msg-encode';
import {
  BadwordProvider,
  OnClientBadwordViolation,
  Reconnect,
} from '../src/feats';
import { KoishiContextService } from '../src/koishi';
import { OnRoomJoinPlayer } from '../src/room';
import { randomRoomFixture } from './random-room-fixture';

async function fixture(flags: string[]) {
  const { ctx, room, random, players } = randomRoomFixture(flags);
  const [client] = players;
  ctx.fileResource = {
    ensureInitialized: jest.fn(),
    getDataOrEmpty: () => ({
      level0: [],
      level1: ['mild'],
      level2: ['strong'],
      level3: ['severe'],
    }),
  };
  const reports = jest.fn();
  ctx.middleware(OnClientBadwordViolation, async (e, _client, next) => {
    reports(e);
    return next();
  });
  const command = jest.fn();
  (KoishiContextService.prototype as any).registerChatBridge.call({
    ctx,
    dispatchCommandToKoishi: command,
  });
  await new BadwordProvider(ctx).init();
  await random.init();
  const broadcast = jest.fn();
  ctx.middleware(YGOProCtosChat, async (msg, _client, next) => {
    broadcast(msg.msg);
    return next();
  });
  const chat = (msg: string, sender = client) =>
    ctx.dispatch(new YGOProCtosChat().fromPartial({ msg }), sender);
  return { ctx, room, client, chat, reports, broadcast, command };
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
});
afterEach(() => {
  jest.useRealTimers();
});

test.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])('filter scope with badwords=%s and MyCard=%s', async (enabled, mycard) => {
  const { ctx, client, room, chat, reports, broadcast } = await fixture([
    ...(enabled ? ['ENABLE_BADWORDS'] : []),
    ...(mycard ? ['MYCARD_ENABLED'] : []),
  ]);
  await chat('mild');
  expect(broadcast).toHaveBeenLastCalledWith(enabled ? '**' : 'mild');
  room.randomType = undefined;
  room.mycardArena = 'athletic';
  await chat('strong');
  expect(reports).toHaveBeenCalledTimes(enabled ? 2 : 0);
  room.mycardArena = undefined;
  for (const name of ['plain', 'locked$pass', 'tournament']) {
    client.roomName = room.name = name;
    await chat('mild');
    expect(broadcast).toHaveBeenLastCalledWith(
      enabled && mycard ? '**' : 'mild',
    );
  }
  expect(client.randomChatMuted).toBeFalsy();
  expect(client.disconnect).not.toHaveBeenCalled();
  reports.mockClear();
  client.sendChat.mockClear();
  room.windbot = { name: 'bot', deck: 'deck' };
  await chat('mild');
  await chat('severe');
  expect(broadcast).toHaveBeenLastCalledWith('severe');
  expect(client.sendChat).not.toHaveBeenCalled();
  expect(reports).not.toHaveBeenCalled();
  await ctx.aragami.destroy();
});

test('crossing five mutes through reconnect while commands still stop at Koishi', async () => {
  const { ctx, room, client, chat, reports, broadcast, command } =
    await fixture(['ENABLE_BADWORDS']);
  await chat('strong');
  await chat('strong');
  expect(client.randomChatMuted).toBe(true);
  expect(client.disconnect).not.toHaveBeenCalled();
  const replacement = Object.assign(
    Object.create(Object.getPrototypeOf(client)),
    { sendChat: jest.fn() },
  );
  (new Reconnect(ctx) as any).importClientData(replacement, client, room, 0);
  expect(replacement.randomChatMuted).toBe(true);
  await chat('hello', replacement);
  await chat('severe', replacement);
  expect(replacement.sendChat).toHaveBeenLastCalledWith(
    '#{banned_chat_tip}',
    expect.any(Number),
  );
  for (const text of ['/help', '  /unknown severe  ', '/投降'])
    await chat(text, replacement);
  expect(command.mock.calls.map(([, msg]) => msg)).toEqual([
    '/help',
    '/unknown severe',
    '/投降',
  ]);
  expect(reports).toHaveBeenCalledTimes(2);
  expect(broadcast).not.toHaveBeenCalled();
  await ctx.aragami.destroy();
});

test('level 3 with prior abuse still disconnects', async () => {
  const { ctx, client, chat } = await fixture(['ENABLE_BADWORDS']);
  await chat('mild');
  await chat('severe');
  expect(client.disconnect).toHaveBeenCalledTimes(1);
  await ctx.aragami.destroy();
});

test('a new random room resets a partial count even without a previous penalty', async () => {
  const { ctx, client, room, chat } = await fixture(['ENABLE_BADWORDS']);
  await chat('severe');
  expect(client.randomChatMuted).toBeFalsy();
  client.roomName = room.name = 'next-room';
  await ctx.dispatch(new OnRoomJoinPlayer(room), client);
  await chat('mild');
  expect(client.randomChatMuted).toBe(false);
  expect(client.disconnect).not.toHaveBeenCalled();
  await ctx.aragami.destroy();
});
