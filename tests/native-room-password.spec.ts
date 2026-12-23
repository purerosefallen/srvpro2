import {
  DefaultHostinfo,
  Room,
  RoomCreateError,
  RoomManager,
} from '../src/room';

function nativeRooms() {
  const manager = new RoomManager({
    get: () => ({
      parseHostinfo: () => DefaultHostinfo,
      lists: async () => [],
    }),
    dispatch: async (event) => event,
    createLogger: () => ({
      info: jest.fn(),
      debug: jest.fn(),
      warn: jest.fn(),
    }),
  } as any);
  const join = (name: string) =>
    manager.findOrCreateNativeRoom(name, {} as any);
  return { manager, join };
}

test('native room passwords use the first two case-sensitive segments', async () => {
  const { join } = nativeRooms();
  const original = await join('ABC$123');
  expect(original).toBeInstanceOf(Room);
  expect(await join('ABC$123')).toBe(original);
  expect(await join('ABC$456')).toEqual(
    new RoomCreateError('#{invalid_password_room}'),
  );
  for (const name of ['ABC$123$extra', 'abc$456', 'XYZ$456', 'ABC', 'ABC$']) {
    expect(await join(name)).toBeInstanceOf(Room);
  }
});

test('the password check is asymmetric and ends when the room closes', async () => {
  const { join } = nativeRooms();
  const plain = (await join('ABC')) as Room;
  expect(await join('ABC$x')).toBeInstanceOf(RoomCreateError);
  await plain.finalize();
  expect(await join('ABC$x')).toBeInstanceOf(Room);
});

test('only one competing password can create a native room', async () => {
  const { join, manager } = nativeRooms();
  const results = await Promise.all([join('M#ABC$x'), join('M#ABC$y')]);
  expect(results.filter((r) => r instanceof RoomCreateError)).toHaveLength(1);
  expect(manager.allRooms()).toHaveLength(1);
  expect(
    await manager.findOrCreateByName('M#ABC$special', {} as any),
  ).toBeInstanceOf(Room);
});
