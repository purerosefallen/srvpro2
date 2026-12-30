import { YGOProMsgSelectYesNo, YGOProStocGameMsg } from 'ygopro-msg-encode';
import {
  CURRENT_REPLAY_RECORD_SCHEMA_VERSION,
  DuelRecordEntity,
  getCurrentReplayRecordCodecDriver,
  getReplayRecordCodecDriver,
} from '../src/feats/cloud-replay';

function encodeLegacyMessagesBase64(messages: YGOProMsgSelectYesNo[]) {
  return Buffer.concat(
    messages.map((msg) =>
      Buffer.from(
        new YGOProStocGameMsg()
          .fromPartial({
            msg,
          })
          .toFullPayload(),
      ),
    ),
  ).toString('base64');
}

function makeRecordEntity(
  schemaVersion: number,
  responses: string,
  messages = '',
) {
  const entity = new DuelRecordEntity();
  Object.assign(entity, {
    id: 1,
    startTime: new Date('2026-06-19T00:00:00Z'),
    endTime: new Date('2026-06-19T00:01:00Z'),
    name: 'room',
    roomIdentifier: 'r'.repeat(64),
    hostInfo: { mode: 0 } as any,
    duelCount: 1,
    winReason: null,
    messages,
    schemaVersion,
    responses,
    seed: Buffer.alloc(32).toString('base64'),
    players: [],
  });
  return entity;
}

describe('replay record codec drivers', () => {
  test('v0 decodes legacy messages and uint8 responses', () => {
    const driver = getReplayRecordCodecDriver(0);
    const message = new YGOProMsgSelectYesNo();
    const responses = Buffer.from([3, 1, 2, 3, 2, 4, 5]).toString('base64');

    expect(
      driver.decodeMessages(encodeLegacyMessagesBase64([message]))[0],
    ).toBeInstanceOf(YGOProMsgSelectYesNo);
    expect(driver.decodeResponses(responses)).toEqual([
      { response: Buffer.from([1, 2, 3]) },
      { response: Buffer.from([4, 5]) },
    ]);
  });

  test('v1 round-trips messages and uint16le responses', () => {
    const driver = getReplayRecordCodecDriver(1);
    const message = new YGOProMsgSelectYesNo();
    const response = Buffer.from([1, 2, 3, 4]);

    expect(
      driver.decodeMessages(driver.encodeMessages([message]))[0],
    ).toBeInstanceOf(YGOProMsgSelectYesNo);
    expect(
      driver.decodeResponses(driver.encodeResponses([{ response }])),
    ).toEqual([{ response }]);
  });

  test('v1 stores a 260-byte response with a two-byte length', () => {
    const driver = getReplayRecordCodecDriver(1);
    const response = Buffer.alloc(260, 0xab);
    const encoded = driver.encodeResponses([{ response }]);
    const payload = Buffer.from(encoded, 'base64');

    expect(payload.readUInt16LE(0)).toBe(260);
    expect(driver.decodeResponses(encoded)).toEqual([{ response }]);
  });

  test('v1 rejects responses that exceed uint16 length', () => {
    const driver = getReplayRecordCodecDriver(1);

    expect(() =>
      driver.encodeResponses([{ response: Buffer.alloc(0x10000) }]),
    ).toThrow(/exceeds v1 limit/);
  });

  test('drivers return empty arrays for empty strings and reject malformed data', () => {
    const driver = getReplayRecordCodecDriver(1);

    expect(driver.decodeMessages('')).toEqual([]);
    expect(driver.decodeResponses('')).toEqual([]);
    expect(() =>
      driver.decodeResponses(Buffer.from([4, 0, 1]).toString('base64')),
    ).toThrow(/Malformed v1/);
  });

  test('registry exposes v2 as current and rejects unknown versions', () => {
    expect(CURRENT_REPLAY_RECORD_SCHEMA_VERSION).toBe(2);
    expect(getCurrentReplayRecordCodecDriver().schemaVersion).toBe(2);
    expect(() => getReplayRecordCodecDriver(99)).toThrow(/Unsupported/);
  });
});

describe('DuelRecordEntity record codec integration', () => {
  test('schemaVersion 0 records decode legacy responses', () => {
    const responses = Buffer.from([3, 1, 2, 3]).toString('base64');
    const record = makeRecordEntity(0, responses).toDuelRecord();

    expect(record.responses).toEqual([{ response: Buffer.from([1, 2, 3]) }]);
  });

  test('schemaVersion 1 records decode long responses', () => {
    const response = Buffer.alloc(260, 0xcd);
    const responses = getReplayRecordCodecDriver(1).encodeResponses([
      { response },
    ]);
    const record = makeRecordEntity(1, responses).toDuelRecord();

    expect(record.responses).toEqual([{ response }]);
  });
});

describe('v2 wire format', () => {
  const codec = getReplayRecordCodecDriver(2);
  const first = {
    pos: 3,
    timeConfirmMs: 80,
    responseMs: 500,
    response: Buffer.from([0xff, 0x02]),
  };
  const second = {
    pos: 0,
    timeConfirmMs: null,
    responseMs: 70000,
    response: Buffer.from([5]),
  };
  const wire = Buffer.from(
    '020350000000f4010000ff020100ffffffff7011010005',
    'hex',
  );
  test('two packed records round trip through the driver and entity', () => {
    const raw = wire.toString('base64');
    expect(codec.encodeResponses([first, second])).toBe(raw);
    expect(makeRecordEntity(2, raw).toDuelRecord().responses).toEqual([
      first,
      second,
    ]);
    expect(codec.encodeResponses([])).toBe('');
    expect(codec.decodeResponses('')).toEqual([]);
    const max = { ...first, timeConfirmMs: 0, response: Buffer.alloc(255) };
    expect(codec.decodeResponses(codec.encodeResponses([max]))).toEqual([max]);
  });
  test.each([Buffer.alloc(0), Buffer.alloc(256)])(
    'rejects invalid lengths %#',
    (response) => {
      expect(() => codec.encodeResponses([{ ...first, response }])).toThrow(
        /length/,
      );
    },
  );
  test.each([
    wire.subarray(0, 9),
    wire.subarray(0, 11),
    wire.subarray(0, -1),
    Buffer.alloc(10),
    Buffer.from('0104000000000100000000', 'hex'),
  ])('rejects malformed bytes %#', (data) => {
    expect(() => codec.decodeResponses(data.toString('base64'))).toThrow(/v2/);
  });
  test.each([
    { pos: 4 },
    { pos: -1 },
    { responseMs: 5 },
    { timeConfirmMs: 0xffffffff },
    { responseMs: NaN },
    { responseMs: 1.1 },
  ])('rejects invalid metadata %j', (fields) => {
    expect(() => codec.encodeResponses([{ ...first, ...fields }])).toThrow(
      /metadata/,
    );
  });
  test('old data has no invented timing and produces identical YRP bytes', () => {
    const records = [0, 1, 2].map((version) =>
      makeRecordEntity(
        version,
        getReplayRecordCodecDriver(version).encodeResponses([first, second]),
      ).toDuelRecord(),
    );
    for (const old of records.slice(0, 2)) {
      expect(old.responses[0].pos).toBeUndefined();
      expect(old.responses[0].timeConfirmMs).toBeUndefined();
      expect(old.responses[0].responseMs).toBeUndefined();
    }
    const yrps = records.map((record) =>
      record.toYrp({ hostinfo: { mode: 0 } as any, isTag: false }).toYrp(),
    );
    expect(yrps[2]).toEqual(yrps[0]);
    expect(yrps[2]).toEqual(yrps[1]);
  });
});
