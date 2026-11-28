import type { FastifyRequest } from 'fastify';
import type pg from 'pg';
import { HttpError } from '../../core/http/errors.js';
import { orderEvent, userIdOf } from './http.js';
import { findOrder } from './repository.js';
import type { OutsideReasonValue } from './schemas.js';

/**
 * An order the patient got outside the hospital (#1263): a mark beside the order, never a status
 * of it (`order_outside_marks`, migration 0173). While one stands the order is not collected,
 * moved on or completed, so nothing is charged. Every change takes the order's row lock first.
 */

/** The standing mark of an order, or null. Read it after locking the order, never with it. */
export async function standingOutsideMark(
  client: pg.ClientBase,
  orderId: string,
): Promise<{ id: string } | null> {
  const { rows } = await client.query<{ id: string }>(
    'select id from order_outside_marks where order_id = $1 and undone_at is null',
    [orderId],
  );
  return rows[0] ?? null;
}

/** Refuses work on an order marked as got outside (409 `obtained_outside`). */
export async function refuseOutside(client: pg.ClientBase, orderId: string): Promise<void> {
  if (await standingOutsideMark(client, orderId)) {
    throw new HttpError(409, 'obtained_outside', 'The order was got outside the hospital');
  }
}

/** What the database refuses a mark for, by the constraint its trigger or index names. */
const REFUSALS: Record<string, () => HttpError> = {
  order_outside_marks_one_standing: () =>
    new HttpError(409, 'already_marked', 'The order is already marked'),
  order_outside_marks_sample_stands: () =>
    new HttpError(409, 'already_collected', 'The order has a sample the laboratory holds'),
};

/**
 * Marks an order the caller reaches as got outside: not a diet order, and not started. The
 * pharmacy (`medicine`) also marks a line in progress, with the units not dispensed here. Audits
 * the mark and the order, and emits `order.marked_outside` (ids and the reason's code).
 */
export async function markOrderOutside(
  request: FastifyRequest,
  orderId: string,
  reason: OutsideReasonValue,
  medicine?: { quantity: number | null },
): Promise<void> {
  const order = await findOrder(request.txClient, orderId, { forUpdate: true });
  if (!order) throw new HttpError(404, 'order_not_found', 'No such order');
  if (order.type === 'diet') {
    throw new HttpError(409, 'diet_order', 'A diet order is not got outside');
  }
  const startedHere = medicine && order.type === 'medication' && order.status === 'in_progress';
  if (order.status !== 'placed' && order.status !== 'accepted' && !startedHere) {
    throw new HttpError(409, 'invalid_transition', `A ${order.status} order is not marked`);
  }
  let markId: string;
  try {
    const { rows } = await request.txClient.query<{ id: string }>(
      `insert into order_outside_marks (tenant_id, order_id, reason, marked_by, quantity)
       values (app_tenant_id(), $1, $2, $3, $4) returning id`,
      [order.id, reason, userIdOf(request), medicine?.quantity ?? null],
    );
    markId = rows[0]?.id ?? '';
  } catch (error) {
    const { constraint } = (error ?? {}) as { constraint?: unknown };
    const refusal = typeof constraint === 'string' ? REFUSALS[constraint] : undefined;
    throw refusal ? refusal() : error;
  }
  request.audit('create', 'order_outside_mark', markId);
  request.audit('update', 'order', order.id);
  await request.emit('order.marked_outside', order.id, { ...orderEvent(order), markId, reason });
}

/**
 * Undoes the standing mark named, also after the visit closed: the mark stays as history. 409
 * `not_marked` when it no longer stands (someone undid it meanwhile).
 */
export async function undoOrderOutside(
  request: FastifyRequest,
  orderId: string,
  markId: string,
): Promise<void> {
  const order = await findOrder(request.txClient, orderId, { forUpdate: true });
  if (!order) throw new HttpError(404, 'order_not_found', 'No such order');
  const standing = await standingOutsideMark(request.txClient, order.id);
  if (!standing || standing.id !== markId) {
    throw new HttpError(409, 'not_marked', 'That mark no longer stands');
  }
  await request.txClient.query(
    'update order_outside_marks set undone_at = now(), undone_by = $2 where id = $1',
    [standing.id, userIdOf(request)],
  );
  request.audit('update', 'order_outside_mark', standing.id);
  request.audit('update', 'order', order.id);
  await request.emit('order.outside_undone', order.id, {
    ...orderEvent(order),
    markId: standing.id,
  });
}
