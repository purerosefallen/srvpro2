import { Aragami } from 'aragami';
import { ProtoMiddlewareDispatcher } from 'nfkit';
import { Client } from '../src/client';
import {
  ClientKeyProvider,
  RandomDuelProvider,
  WaitForPlayerProvider,
} from '../src/feats';
import {
  DefaultHostinfo,
  DefaultHostInfoProvider,
  DuelStage,
  Room,
  RoomManager,
} from '../src/room';

export function randomRoomFixture(flags: string[] = [], mode = 0) {
  const events = new ProtoMiddlewareDispatcher<[Client]>({
    acceptResult: () => true,
    errorHandler: (error) => {
      throw error;
    },
  });
  const aragami = new Aragami({});
  const deps = new Map<any, any>();
  const ctx: any = {
    aragami,
    get: (token) => deps.get(token()),
    config: {
      getBoolean: (key) => key === 'ENABLE_RANDOM_DUEL' || flags.includes(key),
      getInt: (key) => (key === 'RANDOM_DUEL_HANG_TIMEOUT' ? 90 : 0),
      getString: () => '',
      getStringArray: () => ['S'],
    },
    createLogger: () => ({
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    }),
    middleware: events.middleware.bind(events),
    dispatch: events.dispatch.bind(events),
  };
  const room = new Room(ctx, 'fixture', {}, { ...DefaultHostinfo, mode });
  room.randomType = 'S';
  room.duelStage = DuelStage.Dueling;
  const players = Array.from({ length: room.players.length }, (_, pos) =>
    Object.assign(new Client(ctx), {
      pos,
      name: 'P' + pos,
      ip: '192.0.2.' + (pos + 1),
      roomName: room.name,
      sendChat: jest.fn(),
      send: jest.fn(),
      disconnect: jest.fn(),
    }),
  );
  room.players = players;
  deps.set(RoomManager, {
    findByName: (name) => (name === room.name ? room : undefined),
    allRooms: () => [room],
  });
  deps.set(DefaultHostInfoProvider, {
    registerRoomMode: jest.fn().mockReturnThis(),
  });
  deps.set(ClientKeyProvider, new ClientKeyProvider(ctx));
  const wait = new WaitForPlayerProvider(ctx);
  deps.set(WaitForPlayerProvider, wait);
  const random = new RandomDuelProvider(ctx);
  deps.set(RandomDuelProvider, random);
  return { ctx, room, players, wait, random, deps };
}
