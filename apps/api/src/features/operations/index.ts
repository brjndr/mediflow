import type { FastifyPluginAsync } from 'fastify';
import type pg from 'pg';
import { ambulanceRoutes } from './ambulance.js';
import { bloodBankRoutes } from './bloodbank.js';
import { bloodDonorRoutes } from './blooddonors.js';
import { bloodReactionRoutes } from './bloodreactions.js';
import { bloodRecallRoutes } from './bloodrecalls.js';
import { bloodTestingRoutes } from './bloodtesting.js';
import { BLOOD_EXPIRY_JOB, expireBloodUnitsEverywhere } from './expiry.js';
import { housekeepingRoutes, subscribeToReleasedBeds } from './housekeeping.js';
import { OPERATIONS_PERMISSIONS } from './permissions.js';
import { leaveRoutes } from './leave.js';
import { rosterRoutes } from './roster.js';
import { rosterPlanRoutes } from './rosterplan.js';
import { OPERATIONS_SCHEMAS, RECALL_SCHEMAS } from './schemas.js';

/**
 * Hospital operations (BE-30, #200): duty rosters, the blood bank, ambulances and bed cleaning
 * tasks. Four hospital switches, one for each: `roster`, `bloodbank`, `ambulance` and
 * `housekeeping`. Publishes `roster.shift_scheduled`, `roster.shift_cancelled`,
 * `blood.unit_registered`, `blood.unit_status_changed`, `blood.donor_registered`,
 * `blood.donor_deferred`, `blood.collection_recorded`, `blood.unit_screened`,
 * `blood.crossmatch_recorded`, `blood.reaction_recorded`, `blood.unit_recalled`, `ambulance.trip_requested`,
 * `ambulance.trip_status_changed`, `cleaning.task_created` and `cleaning.task_completed`, and
 * subscribes to `bed.released` to make the cleaning task for the bed.
 */
export const operationsFeature: FastifyPluginAsync = async (app) => {
  app.permissions.register('operations', OPERATIONS_PERMISSIONS);
  for (const schema of [...OPERATIONS_SCHEMAS, ...RECALL_SCHEMAS]) app.addSchema(schema);
  await app.register(rosterRoutes);
  await app.register(rosterPlanRoutes);
  await app.register(leaveRoutes);
  await app.register(bloodBankRoutes);
  await app.register(bloodDonorRoutes);
  await app.register(bloodTestingRoutes);
  await app.register(bloodReactionRoutes);
  await app.register(bloodRecallRoutes);
  await app.register(ambulanceRoutes);
  await app.register(housekeepingRoutes);
  subscribeToReleasedBeds(app);
  app.jobs.work(BLOOD_EXPIRY_JOB, () => expireBloodUnitsEverywhere(app.database.pool));
  app.jobs.schedule(BLOOD_EXPIRY_JOB, '*/15 * * * *');
  app.visitHolds.register('ambulance', hasAmbulanceTripOn);
  app.visitHolds.register('transfusion_reactions', hasTransfusionReactionOn);
  app.visitHolds.register('blood_units', hasBloodUnitOn);
};

/**
 * A visit a unit was issued to is not cancelled while the unit is issued or transfused (#1287),
 * charged or not. A unit discarded afterwards no longer holds it.
 */
async function hasBloodUnitOn(client: pg.ClientBase, encounterId: string): Promise<boolean> {
  const { rowCount } = await client.query(
    `select 1 from blood_unit_events e
       join blood_units u on u.tenant_id = e.tenant_id and u.id = e.blood_unit_id
     where e.encounter_id = $1 and u.status in ('issued', 'transfused') limit 1`,
    [encounterId],
  );
  return (rowCount ?? 0) > 0;
}

/** A visit with a trip not cancelled is not cancelled (#1214, #1223). */
async function hasAmbulanceTripOn(client: pg.ClientBase, encounterId: string): Promise<boolean> {
  const { rowCount } = await client.query(
    "select 1 from ambulance_trips where encounter_id = $1 and status <> 'cancelled' limit 1",
    [encounterId],
  );
  return (rowCount ?? 0) > 0;
}

/** A visit a transfusion reaction names is not cancelled: it is a safety record (#1245). */
async function hasTransfusionReactionOn(
  client: pg.ClientBase,
  encounterId: string,
): Promise<boolean> {
  const { rowCount } = await client.query(
    'select 1 from transfusion_reactions where encounter_id = $1 limit 1',
    [encounterId],
  );
  return (rowCount ?? 0) > 0;
}
