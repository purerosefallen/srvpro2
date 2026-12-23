import { Aragami, CacheKey, RedisDriver } from 'aragami';
import { IpResolver } from '../src/client/ip-resolver';
import { ClientKeyProvider } from '../src/feats/client-key-provider';
import {
  OnClientBadwordViolation,
  OnClientWaitTimeout,
  RandomDuelProvider,
} from '../src/feats/random-duel';
import { DefaultHostInfoProvider, OnRoomJoinPlayer } from '../src/room';
import { YGOProCtosDisconnect } from '../src/utility/ygopro-ctos-disconnect';

const uri = process.env.SRVPRO_TEST_REDIS_URI;
const backends = ['memory', ...(uri ? ['redis'] : [])];

class ConnectedIpCountCache {
  @CacheKey()
  ip!: string;

  count!: number;
}

class BadIpCountCache extends ConnectedIpCountCache {}

class RandomDuelDisciplineCache {
  @CacheKey()
  clientKey!: string;

  count = 0;
  abuseCount = 0;
  reasons: string[] = [];
  needTip = false;
  expireAt = 0;
}

function makeIpClient(physicalIp: string, internal = false) {
  return {
    physicalIp: () => physicalIp,
    ip: '',
    isInternal: internal,
    disconnect: jest.fn(),
  } as any;
}

function resolverFor(aragami: Aragami, disableLimit = false) {
  const handlers = new Map<unknown, any>();
  const resolver = new IpResolver({
    aragami,
    config: {
      getBoolean: () => disableLimit,
      getStringArray: () => ['198.51.100.0/24'],
    },
    createLogger: () => ({
      info: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
    }),
    middleware: (event: unknown, handler: any) => handlers.set(event, handler),
  } as any);
  return {
    resolver,
    release: (client: any) =>
      handlers.get(YGOProCtosDisconnect)({}, client, async () => {}),
  };
}

function randomDuelFor(aragami: Aragami) {
  const middleware = new Map<unknown, any>();
  const hostInfoProvider = { registerRoomMode: jest.fn() };
  hostInfoProvider.registerRoomMode.mockReturnValue(hostInfoProvider);
  const provider = new RandomDuelProvider({
    aragami,
    createLogger: () => ({
      info: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
    }),
    middleware: (event: unknown, handler: any) =>
      middleware.set(event, handler),
    config: {
      getBoolean: (key: string) => key === 'ENABLE_RANDOM_DUEL',
      getInt: () => 0,
      getStringArray: () => ['S'],
    },
    get: (factory: () => unknown) => {
      const token = factory();
      if (token === ClientKeyProvider)
        return { getClientKey: (client: any) => client.name };
      if (token === DefaultHostInfoProvider) return hostInfoProvider;
      return { enabled: false, registerTick: jest.fn() };
    },
  } as any);
  return { provider, middleware };
}

describe.each(backends)('atomic cache counts in %s mode', (backend) => {
  let aragami: Aragami;
  let peer: Aragami;

  beforeEach(() => {
    aragami = new Aragami({ redis: backend === 'redis' ? { uri } : undefined });
    peer = backend === 'redis' ? new Aragami({ redis: { uri } }) : aragami;
  });

  afterEach(async () => {
    await Promise.all([
      aragami.clear('ConnectedIpCountCache'),
      aragami.clear('BadIpCountCache'),
      aragami.clear('RandomDuelDisciplineCache'),
      aragami.clear('RandomDuelOpponentCache'),
    ]);
    await aragami.destroy();
    if (peer !== aragami) await peer.destroy();
  });

  it('migrates counts during concurrent admission and releases each registered IP once', async () => {
    const clients = Array.from({ length: 10 }, () =>
      makeIpClient('203.0.113.101'),
    );
    const ip = '::ffff:203.0.113.101';
    await aragami.set(ConnectedIpCountCache, { ip, count: 1 }, { ttl: 10000 });
    const a = resolverFor(aragami);
    const b = resolverFor(peer);
    await a.resolver.init();
    await b.resolver.init();
    const admissions = await Promise.all(
      clients.map((client, i) => (i % 2 ? a : b).resolver.setClientIp(client)),
    );
    expect(admissions.filter(Boolean)).toHaveLength(1);
    expect(await a.resolver.getConnectedIpCount(ip)).toBe(11);
    expect(
      clients.filter((client) => client.disconnect.mock.calls.length),
    ).toHaveLength(1);
    if (aragami.driver instanceof RedisDriver) {
      await aragami.driver.useTempRedisClient(async (redis) => {
        expect(await redis.pttl(`ConnectedIpCountCache:${ip}`)).toBeGreaterThan(
          86_390_000,
        );
      });
    }
    await Promise.all(
      clients.flatMap((client, i) => [
        (i % 2 ? a : b).release(client),
        (i % 2 ? a : b).release(client),
      ]),
    );
    expect(await a.resolver.getConnectedIpCount(ip)).toBe(1);
    const others = makeIpClient('203.0.113.102');
    await a.resolver.setClientIp(others);
    await a.release(others);
    expect(
      await aragami.has(ConnectedIpCountCache, '::ffff:203.0.113.102'),
    ).toBe(false);
  });

  it('preserves exemptions and the bad-IP threshold under simultaneous increments', async () => {
    const a = resolverFor(aragami);
    const b = resolverFor(peer);
    const disabled = resolverFor(aragami, true);
    const ip = '::ffff:203.0.113.103';
    await Promise.all([
      a.resolver.init(),
      b.resolver.init(),
      disabled.resolver.init(),
    ]);
    const ordinary = makeIpClient('203.0.113.103');
    await a.resolver.setClientIp(ordinary);
    for (const subject of [
      makeIpClient('203.0.113.103', true),
      makeIpClient('127.0.0.1'),
      makeIpClient('198.51.100.1'),
    ]) {
      await a.resolver.setClientIp(subject);
      await a.release(subject);
    }
    const uncounted = makeIpClient('203.0.113.103');
    expect(await disabled.resolver.setClientIp(uncounted)).toBe(false);
    await disabled.release(uncounted);
    expect(await a.resolver.getConnectedIpCount(ip)).toBe(1);

    await aragami.set(BadIpCountCache, { ip, count: 2 }, { ttl: 10000 });
    await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        (i % 2 ? a : b).resolver.addBadIp(ip),
      ),
    );
    expect(await a.resolver.getBadIpCount(ip)).toBe(6);
    const rejected = makeIpClient('203.0.113.103');
    expect(await b.resolver.setClientIp(rejected)).toBe(true);
    expect(rejected.disconnect).toHaveBeenCalledTimes(1);
    await b.release(rejected);
    await a.release(ordinary);
  });

  it('preserves legacy discipline, atomically applies simultaneous penalties, and resets abuse on join', async () => {
    const a = randomDuelFor(aragami);
    const b = randomDuelFor(peer);
    await Promise.all([a.provider.init(), b.provider.init()]);
    const clientKey = 'legacy-duelist';
    const client: any = {
      name: clientKey,
      pos: 0,
      disconnect: jest.fn(),
      sendChat: jest.fn(),
    };
    const room: any = {
      randomType: 'S',
      playingPlayers: [client],
      sendChat: jest.fn(),
    };
    await aragami.set(
      RandomDuelDisciplineCache,
      {
        clientKey,
        count: 2,
        abuseCount: 1,
        reasons: ['FLEE'],
        expireAt: Date.now() + 60000,
      },
      { ttl: 60000 },
    );
    await Promise.all(
      Array.from({ length: 4 }, (_, i) => {
        const target = i % 2 ? a : b;
        return target.middleware.get(OnClientWaitTimeout)(
          new OnClientWaitTimeout(room, client, i % 2 ? 'ready' : 'hang'),
          client,
          async () => {},
        );
      }),
    );
    const discipline = () => (a.provider as any).getDiscipline(clientKey);
    expect(await discipline()).toMatchObject({
      count: 6,
      abuseCount: 1,
      needTip: true,
    });
    expect((await discipline()).reasons.sort()).toEqual([
      'AFK',
      'FLEE',
      'ZOMBIE',
    ]);

    const sendViolation = (level: number) =>
      b.middleware.get(OnClientBadwordViolation)(
        new OnClientBadwordViolation(client, room, 'test', level),
        client,
        async () => {},
      );
    await sendViolation(2);
    expect(await discipline()).toMatchObject({ count: 6, abuseCount: 4 });
    await sendViolation(1);
    expect(await discipline()).toMatchObject({ count: 7, abuseCount: 5 });
    expect(client.disconnect).not.toHaveBeenCalled();
    expect(client.randomChatMuted).toBe(true);
    await sendViolation(3);
    expect(await discipline()).toMatchObject({ count: 7, abuseCount: 5 });
    expect(
      (await (a.provider as any).resolveJoinState('S', clientKey)).errorMessage,
    ).toContain('random_banned');

    const next = jest.fn();
    await a.middleware.get(OnRoomJoinPlayer)({ room }, client, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(await discipline()).toMatchObject({ count: 7, abuseCount: 0 });
    expect(client.randomChatMuted).toBe(false);
  });

  it('starts expired discipline from zero even when the old body is still present', async () => {
    const { provider, middleware } = randomDuelFor(aragami);
    await provider.init();
    const clientKey = 'expired-duelist';
    await aragami.set(
      RandomDuelDisciplineCache,
      {
        clientKey,
        count: 99,
        abuseCount: 12,
        reasons: ['ABUSE'],
        needTip: true,
        expireAt: Date.now() - 1,
      },
      { ttl: 60000 },
    );
    const client: any = {
      name: clientKey,
      sendChat: jest.fn(),
      disconnect: jest.fn(),
    };
    const room: any = { randomType: 'S', playingPlayers: [client] };
    await middleware.get(OnClientWaitTimeout)(
      new OnClientWaitTimeout(room, client, 'hang'),
      client,
      async () => {},
    );
    expect(await (provider as any).getDiscipline(clientKey)).toMatchObject({
      count: 1,
      abuseCount: 0,
      reasons: ['AFK'],
      needTip: true,
    });
  });
});
