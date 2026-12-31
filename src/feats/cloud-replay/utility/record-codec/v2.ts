import type { DuelResponse, TimedResponse } from '../../../../room';
import type { ReplayRecordCodecDriver } from './types';
import { decodeMessagesV0, encodeMessagesV0 } from './v0';

// Each header is followed immediately by the raw CTOS_RESPONSE bytes.
// u8 length | u8 absolute seat | u32le confirmation | u32le response
const HEADER = 10;
const NO_CONFIRM = 0xffffffff;

function validate(pos: number, confirm: number | null, elapsed: number) {
  if (
    !Number.isInteger(pos) ||
    pos < 0 ||
    pos > 3 ||
    !Number.isInteger(elapsed) ||
    elapsed < 0 ||
    elapsed > 0xffffffff ||
    (confirm !== null &&
      (!Number.isInteger(confirm) ||
        confirm < 0 ||
        confirm >= NO_CONFIRM ||
        confirm > elapsed))
  ) {
    throw new Error('Invalid v2 replay response metadata');
  }
}

export function encodeResponsesV2(entries: DuelResponse[]) {
  const data = Buffer.alloc(
    entries.reduce((size, { response }) => size + HEADER + response.length, 0),
  );
  let offset = 0;
  for (const { response, pos, timeConfirmMs, responseMs } of entries) {
    if (!response.length || response.length > 255)
      throw new Error('Invalid v2 replay response length');
    validate(pos, timeConfirmMs, responseMs);
    data.writeUInt8(response.length, offset);
    data.writeUInt8(pos, offset + 1);
    data.writeUInt32LE(timeConfirmMs ?? NO_CONFIRM, offset + 2);
    data.writeUInt32LE(responseMs, offset + 6);
    response.copy(data, offset + HEADER);
    offset += HEADER + response.length;
  }
  return data.toString('base64');
}

export function decodeResponsesV2(raw: string) {
  const data = Buffer.from(raw, 'base64');
  const entries: TimedResponse[] = [];
  for (let offset = 0; offset < data.length; ) {
    const length = data[offset];
    const end = offset + HEADER + length;
    if (!length || end > data.length)
      throw new Error('Malformed v2 replay responses payload');
    const pos = data[offset + 1];
    const confirm = data.readUInt32LE(offset + 2);
    const timeConfirmMs = confirm === NO_CONFIRM ? null : confirm;
    const responseMs = data.readUInt32LE(offset + 6);
    validate(pos, timeConfirmMs, responseMs);
    entries.push({
      response: data.subarray(offset + HEADER, end),
      pos,
      timeConfirmMs,
      responseMs,
    });
    offset = end;
  }
  return entries;
}

export const replayRecordCodecDriverV2: ReplayRecordCodecDriver = {
  schemaVersion: 2,
  encodeMessages: encodeMessagesV0,
  decodeMessages: decodeMessagesV0,
  encodeResponses: encodeResponsesV2,
  decodeResponses: decodeResponsesV2,
};
