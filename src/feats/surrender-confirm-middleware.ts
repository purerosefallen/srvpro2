import {
  ChatColor,
  NetPlayerType,
  YGOProCtosSurrender,
  YGOProMsgNewTurn,
  YGOProStocTeammateSurrender,
} from 'ygopro-msg-encode';
import { Context } from '../app';
import { Client } from '../client';
import { YGOProCtosDisconnect } from '../utility';
import {
  Room,
  DuelStage,
  RoomManager,
  OnRoomWin,
  OnRoomFinalize,
  OnRoomDuelStart,
} from '../room';
import { RandomDuelProvider } from './random-duel';

// Only Koishi constructs this subclass. A wire CTOS_SURRENDER is a button press.
export class SurrenderCommand extends YGOProCtosSurrender {}

type PendingSurrender = {
  turn: number;
  duel: number;
  positions: Set<number>;
};

export class SurrenderConfirmMiddleware {
  private pendingByRoom = new WeakMap<Room, PendingSurrender>();

  constructor(private ctx: Context) {}

  async init() {
    for (const event of [OnRoomWin, OnRoomFinalize, OnRoomDuelStart]) {
      this.ctx.middleware(event, async ({ room }, _client, next) => {
        this.clearPending(room);
        return next();
      });
    }
    this.ctx.middleware(YGOProMsgNewTurn, async (msg, client, next) => {
      const room = this.getRoom(client);
      if (!room || (msg.player & 0x2) !== 0) return next();
      const pending = this.pendingByRoom.get(room);
      this.clearPending(room);
      if (pending && !room.isTag) {
        await Promise.all(
          [...pending.positions].map((pos) =>
            room.players[pos]?.sendChat(
              '#{surrender_canceled}',
              ChatColor.BABYBLUE,
            ),
          ),
        );
      }
      return next();
    });

    this.ctx.middleware(
      YGOProCtosSurrender,
      async (msg, client, next) => {
        const room = this.getRoom(client);
        if (
          !room ||
          room.finalizing ||
          room.matchResultDecided ||
          room.duelStage !== DuelStage.Dueling ||
          client.pos >= NetPlayerType.OBSERVER ||
          room.players[client.pos] !== client
        )
          return;
        if (client.isInternal) return next();

        const teammate = room.isTag
          ? this.getTeammate(room, client)
          : undefined;
        const pending = this.getPending(room);
        // Permission was checked when the request was made, even if an
        // early-surrender exemption has since ended.
        if (
          room.isTag
            ? teammate && pending?.has(teammate.pos)
            : pending?.has(client.pos)
        ) {
          this.clearPending(room);
          return next();
        }
        if (pending?.has(client.pos)) return;

        if (
          !this.ctx.get(() => RandomDuelProvider).canSurrender(room, client)
        ) {
          await client.sendChat('#{surrender_denied}', ChatColor.BABYBLUE);
          return;
        }
        if (!room.isTag) {
          if (!(msg instanceof SurrenderCommand)) return next();
          this.request(room, client.pos);
          await client.sendChat('#{surrender_confirm}', ChatColor.BABYBLUE);
          return;
        }
        if (!teammate || teammate.isInternal || teammate.disconnected) {
          this.clearPending(room);
          return next();
        }

        this.request(room, client.pos);
        await Promise.all([
          client.send(new YGOProStocTeammateSurrender()),
          teammate.send(new YGOProStocTeammateSurrender()),
        ]);
        return;
      },
      true,
    );

    this.ctx.middleware(
      YGOProCtosDisconnect,
      async (_msg, client, next) => {
        const room = this.getRoom(client);
        if (
          !room ||
          !room.isTag ||
          room.duelStage !== DuelStage.Dueling ||
          client.pos >= NetPlayerType.OBSERVER
        ) {
          return next();
        }

        const pending = this.getPending(room);
        if (!pending?.size) {
          return next();
        }

        const teammate = this.getTeammate(room, client);
        if (!teammate) {
          return next();
        }

        // If this disconnecting client is the "waiting for consent" side,
        // treat teammate's pending surrender as confirmed.
        if (pending.has(teammate.pos) && !pending.has(client.pos)) {
          const surrenderClient = teammate;
          this.clearPending(room);
          if (surrenderClient) {
            await room.win({
              player: 1 - room.getIngameDuelPos(surrenderClient),
              type: 0x0,
            });
          }
        }

        // Clear stale pending state when requester disconnects.
        if (pending.has(client.pos)) {
          this.clearPending(room);
        }

        return next();
      },
      true,
    );
  }

  private getRoom(client: Client): Room | undefined {
    if (!client.roomName) {
      return;
    }
    return this.ctx.get(() => RoomManager).findByName(client.roomName);
  }

  private getPending(room: Room) {
    const existing = this.pendingByRoom.get(room);
    const turn = room.turnCount;
    const duel = room.duelRecords.length;
    if (existing?.turn === turn && existing.duel === duel) {
      return existing.positions;
    }
  }

  private request(room: Room, pos: number) {
    const positions = this.getPending(room) ?? new Set<number>();
    positions.add(pos);
    this.pendingByRoom.set(room, {
      turn: room.turnCount,
      duel: room.duelRecords.length,
      positions,
    });
  }

  private clearPending(room: Room) {
    this.pendingByRoom.delete(room);
  }

  private getTeammate(room: Room, client: Client): Client | undefined {
    const duelPos = room.getDuelPos(client);
    if (duelPos < 0) {
      return undefined;
    }
    return room.getDuelPosPlayers(duelPos).find((p) => p !== client);
  }
}
