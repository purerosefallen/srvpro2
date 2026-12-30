import { WindBotProvider } from '../src/feats/windbot';

const bot = {
  name: '星希 & A',
  deck: 'Burn',
  dialog: 'a b',
  deckcode: 'a+b/=',
};
function fixture(endpoint: string, host = 'srvpro2', port = '7911') {
  const get = jest.fn();
  const config = {
    WINDBOT_ENDPOINT: endpoint,
    WINDBOT_MY_IP: host,
    PORT: port,
  };
  const provider = new WindBotProvider({
    config: {
      getBoolean: () => true,
      getInt: () => 4962,
      getString: (key: keyof typeof config) => config[key] ?? '',
    },
    createLogger: () => ({ warn: jest.fn(), debug: jest.fn() }),
    get: () => ({}),
    http: { get },
  } as any);
  const room = { name: 'test', sendChat: jest.fn() } as any;
  return { provider, get, room };
}

test.each([
  ['http://bot:2399', 'srvpro2', '7911', '7911'],
  ['https://bot:2399/base', 'tcp://srvpro2:9000', '7911', '9000'],
  ['http://bot:2399/base/', 'ws://srvpro2:8889/play', '0', '8889'],
  ['https://bot:2399', 'wss://example.org/game', '0', '443'],
])('GET %s appends runbot for %s', async (endpoint, host, port, expected) => {
  const { provider, get, room } = fixture(endpoint, host, port);
  expect(await provider.requestWindbotJoin(room, bot, { hand: 2 })).toBe(true);
  expect(get).toHaveBeenCalledTimes(1);
  const url = new URL(get.mock.calls[0][0]);
  expect(url.origin + url.pathname).toBe(
    endpoint.replace(/\/$/, '') + '/runbot',
  );
  expect(Object.fromEntries(url.searchParams)).toEqual({
    ...bot,
    host,
    port: expected,
    hand: '2',
    version: '4962',
    password: expect.stringMatching(/^AIJOIN#[a-zA-Z0-9]{12}$/),
  });
  expect(
    provider.consumeJoinToken(url.searchParams.get('password')!.slice(7))
      ?.roomName,
  ).toBe('test');
});

test('failed GET never follows redirects or tries the root path', async () => {
  const { provider, get, room } = fixture('http://bot');
  get.mockRejectedValue(new Error('404'));
  expect(await provider.requestWindbotJoin(room, bot)).toBe(false);
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith(
    expect.stringMatching(/^http:\/\/bot\/runbot\?/),
    { maxRedirects: 0 },
  );
  expect(room.sendChat).toHaveBeenCalledTimes(1);
});

test('an invalid TCP callback port prevents HTTP launch', async () => {
  const { provider, get, room } = fixture('http://bot', 'srvpro2', '0');
  expect(await provider.requestWindbotJoin(room, bot)).toBe(false);
  expect(get).not.toHaveBeenCalled();
});

test.each(['ws://bot:2399', 'wss://bot:2399/base/'])(
  'all reverse WS attempts use %s with runbot',
  async (endpoint) => {
    const { provider, get, room } = fixture(endpoint);
    const connect = jest
      .spyOn(provider as any, 'createReverseWsConnection')
      .mockRejectedValue(new Error('404'));
    expect(await provider.requestWindbotJoin(room, bot)).toBe(false);
    expect(connect.mock.calls.length).toBeGreaterThan(1);
    for (const [url] of connect.mock.calls as [URL][]) {
      expect(url.origin + url.pathname).toBe(
        endpoint.replace(/\/$/, '') + '/runbot',
      );
      expect(url.searchParams.get('deckcode')).toBe(bot.deckcode);
    }
    expect(get).not.toHaveBeenCalled();
    expect(room.sendChat).toHaveBeenCalledTimes(1);
  },
);
