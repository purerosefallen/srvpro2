import { RoomEvent } from './room-event';
import type { Room } from '../room';

export class OnRoomFinalize extends RoomEvent {
  constructor(
    room: Room,
    public scoreReset = false,
  ) {
    super(room);
  }
}
