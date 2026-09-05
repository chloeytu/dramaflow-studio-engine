import { EventEmitter } from "node:events";

export interface DramaEvent {
  type: string;
  payload?: unknown;
  at: string;
}

export class EventBus extends EventEmitter {
  publish(type: string, payload?: unknown) {
    this.emit("event", {
      type,
      payload,
      at: new Date().toISOString(),
    } satisfies DramaEvent);
  }
}

export const events = new EventBus();
