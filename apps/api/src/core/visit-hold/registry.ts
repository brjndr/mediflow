import fp from 'fastify-plugin';
import type pg from 'pg';

/**
 * What a module holds on a visit that stops it being cancelled (#1223): billing, a file, a
 * booking. A hold sees ids only, and runs in the request's transaction with the visit locked, so
 * whatever adds to a visit (it reads the row `for share`, #1222) is either seen or refused.
 */
export type VisitHold = (client: pg.ClientBase, encounterId: string) => Promise<boolean>;

export interface VisitHolds {
  register(name: string, hold: VisitHold): void;
  /** Whether any module, or the hold named, holds something on the visit. */
  standing(client: pg.ClientBase, encounterId: string, name?: string): Promise<boolean>;
  /** Whether any module but the hold named holds something on the visit (#1244). */
  standingExcept(client: pg.ClientBase, encounterId: string, name: string): Promise<boolean>;
}

declare module 'fastify' {
  interface FastifyInstance {
    visitHolds: VisitHolds;
  }
}

/** Where a module declares what it holds on a visit without the clinical module knowing it. */
export const visitHoldsPlugin = fp(
  async (app) => {
    const holds = new Map<string, VisitHold>();
    // A misspelt name must never read as "nothing stands", nor leave no hold out.
    const known = (name: string): VisitHold => {
      const hold = holds.get(name);
      if (!hold) throw new Error(`visit_hold_unknown: ${name}`);
      return hold;
    };
    const any = async (client: pg.ClientBase, encounterId: string, except?: VisitHold) => {
      for (const hold of holds.values()) {
        if (hold !== except && (await hold(client, encounterId))) return true;
      }
      return false;
    };
    app.decorate('visitHolds', {
      register(name, hold) {
        if (holds.has(name)) throw new Error(`visit_hold_twice: ${name}`);
        holds.set(name, hold);
      },
      async standing(client, encounterId, name) {
        if (name !== undefined) return known(name)(client, encounterId);
        return any(client, encounterId);
      },
      async standingExcept(client, encounterId, name) {
        return any(client, encounterId, known(name));
      },
    } satisfies VisitHolds);
  },
  { name: 'visit-holds' },
);
