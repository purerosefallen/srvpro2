import { ChatColor, YGOProCtosJoinGame } from 'ygopro-msg-encode';
import { Context } from '../app';
import { RoomCreateError, RoomManager } from '../room';

export class JoinRoom {
  private logger = this.ctx.createLogger(this.constructor.name);

  constructor(private ctx: Context) {}

  async init() {
    this.ctx.middleware(YGOProCtosJoinGame, async (msg, client, next) => {
      if (!msg.pass) {
        return next();
      }
      this.logger.debug({ name: client.name, pass: msg.pass }, 'Joining room');
      const roomManager = this.ctx.get(() => RoomManager);
      const room = await roomManager.findOrCreateNativeRoom(msg.pass, client);
      if (room instanceof RoomCreateError) {
        return client.die(room.message, ChatColor.RED);
      }
      return room.join(client);
    });
  }
}
