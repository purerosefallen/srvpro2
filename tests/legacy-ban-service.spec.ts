import { LegacyBanService, LegacyApiService } from '../src/legacy-api';

function fixture(online: boolean, database = false, existing = false) {
  const addApiMessageHandler = jest.fn();
  const room = {
    allPlayers: online ? [{ name: 'Alice', ip: '192.0.2.1' }] : [],
    kick: jest.fn(),
    sendChat: jest.fn(),
  };
  const allRooms = jest.fn(() => [room]);
  const repo = {
    create: (data) => data,
    findOne: jest.fn(async () => (existing ? {} : null)),
    save: jest.fn(),
  };
  new LegacyBanService({
    createLogger: () => ({ info: jest.fn() }),
    database: database ? { getRepository: () => repo } : undefined,
    get: (token) =>
      token() === LegacyApiService ? { addApiMessageHandler } : { allRooms },
  } as any);
  const [[, , ban]] = addApiMessageHandler.mock.calls;
  return { ban, room, allRooms, repo };
}

test.each([true, false])(
  'ban fails before looking for players without a database (online=%s)',
  async (online) => {
    const { ban, room, allRooms } = fixture(online);
    expect(await ban('Alice')).toEqual(['ban fail', 'Alice']);
    expect(allRooms).not.toHaveBeenCalled();
    expect(room.kick).not.toHaveBeenCalled();
    expect(room.sendChat).not.toHaveBeenCalled();
  },
);
test.each([true, false])(
  'database ban still kicks online players (existing=%s)',
  async (existing) => {
    const { ban, room, repo } = fixture(true, true, existing);
    expect(await ban('Alice')).toEqual(['ban ok', 'Alice']);
    expect(room.kick).toHaveBeenCalledTimes(1);
    expect(repo.save).toHaveBeenCalledTimes(existing ? 0 : 2);
  },
);
