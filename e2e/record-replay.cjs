// Usage: node e2e/record-replay.cjs HOST PORT ID [ID ...]
// Set REPLAY_DIR to a private temporary directory to retain downloaded YRPs.
const assert = require('node:assert/strict');
const { connect } = require('node:net');
const { createHash } = require('node:crypto');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const P = require('ygopro-msg-encode');
const { YGOProYrp } = require('ygopro-yrp-encode');
const { PacketReader } = require('./packet-reader.cjs');

async function request(host, port, pass) {
  const socket = connect({ host, port });
  socket.setTimeout(30000, () => socket.destroy(new Error('Timeout: ' + pass)));
  const packets = [];
  let slots = 0;
  const reader = new PacketReader((packet) => {
    packets.push(packet);
    if (
      pass.startsWith('R#') &&
      packet[2] === P.YGOProStocHsPlayerEnter.identifier &&
      ++slots === 4
    )
      socket.end();
  });
  try {
    socket.write(
      new P.YGOProCtosPlayerInfo()
        .fromPartial({ name: 'ReplayCheck' })
        .toFullPayload(),
    );
    socket.write(
      new P.YGOProCtosJoinGame()
        .fromPartial({
          version: Number(process.env.YGOPRO_VERSION || 0x1362),
          pass,
        })
        .toFullPayload(),
    );
    for await (const chunk of socket) reader.receive(chunk);
    assert.equal(reader.pending.length, 0, pass);
    assert(
      packets.some((p) => p[2] === P.YGOProStocJoinGame.identifier),
      pass,
    );
    assert(
      !packets.some((p) => p[2] === P.YGOProStocErrorMsg.identifier),
      pass,
    );
    if (pass.startsWith('R#')) {
      assert.equal(slots, 4, pass);
      assert(
        packets.filter((p) => p[2] === P.YGOProStocChat.identifier).length >= 4,
        pass,
      );
    } else {
      assert(
        packets.some((p) => p[2] === P.YGOProStocDuelStart.identifier),
        pass,
      );
      assert.equal(packets.at(-1)[2], P.YGOProStocDuelEnd.identifier, pass);
    }
    return packets;
  } finally {
    socket.destroy();
  }
}

async function check(host, port, id) {
  assert(/^\d+$/.test(id));
  await request(host, port, 'R#' + id);
  const views = {};
  for (const view of ['W', 'W0', 'W1', 'W2']) {
    const packets = await request(host, port, view + '#' + id);
    const game = packets.filter((p) => p[2] === P.YGOProStocGameMsg.identifier);
    assert(game.length > 2);
    assert.equal(game[0][3], P.YGOProMsgStart.identifier);
    assert.equal(game.at(-1)[3], P.YGOProMsgWin.identifier);
    views[view] = {
      count: game.length,
      hash: createHash('sha256').update(Buffer.concat(game)).digest('hex'),
    };
  }
  const packets = await request(host, port, 'YRP#' + id);
  const replays = packets.filter((p) => p[2] === P.YGOProStocReplay.identifier);
  assert.equal(replays.length, 1);
  const payload = replays[0].subarray(3);
  const replay = new YGOProYrp().fromYrp(payload);
  assert(replay.responses.length);
  if (process.env.REPLAY_DIR)
    writeFileSync(join(process.env.REPLAY_DIR, id + '.yrp'), payload, {
      mode: 0o600,
    });
  return {
    id: Number(id),
    views,
    responses: replay.responses.length,
    yrp: createHash('sha256').update(payload).digest('hex'),
  };
}

async function run() {
  const [host, port, ...ids] = process.argv.slice(2);
  assert(host && Number(port) && ids.length);
  for (const id of ids)
    console.log(JSON.stringify(await check(host, Number(port), id)));
}
run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
