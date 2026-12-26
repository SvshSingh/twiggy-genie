import { EventEmitter } from 'node:events';
/** In-process fan-out to a user's open SSE streams. */
export const bus = new EventEmitter().setMaxListeners(0);
export type UserEvent = { type: 'cart' } | { type: 'order'; order_id: string; status: string; restaurant: string };
export const emitTo = (userId: string, e: UserEvent) => bus.emit(userId, e);
