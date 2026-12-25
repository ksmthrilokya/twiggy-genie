import { EventEmitter } from 'node:events';

/** In-process pub/sub used to push cart and order updates to SSE clients. */
export type UserEvent =
  | { type: 'order_update'; order: unknown }
  | { type: 'cart_update'; cart: unknown };

export const bus = new EventEmitter();
bus.setMaxListeners(0);

export const publish = (userId: string, ev: UserEvent) => bus.emit(`user:${userId}`, ev);
export const subscribe = (userId: string, fn: (ev: UserEvent) => void) => {
  bus.on(`user:${userId}`, fn);
  return () => bus.off(`user:${userId}`, fn);
};
