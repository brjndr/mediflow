import type { FastifyPluginAsync } from 'fastify';
import type pg from 'pg';
import { CLAIM_SCHEMAS } from './claim-schemas.js';
import { CREDIT_SCHEMAS } from './credit-schemas.js';
import { creditRoutes } from './credit.js';
import { CLAIM_FILE_SCHEMAS, claimFileRoutes } from './claim-files.js';
import { claimExportRoutes, CLAIM_EXPORT_SCHEMAS } from './claim-export.js';
import { registerClaimMerge } from './claim-merge.js';
import { claimRoutes, claimStands, hasClaimOn } from './claims.js';
import { coverageRoutes } from './coverage.js';
import { mastersRoutes } from './masters.js';
import { INSURANCE_PERMISSIONS } from './permissions.js';
import { INSURANCE_SCHEMAS } from './schemas.js';
import { splitRoutes } from './split.js';
import { subscribeToPayerReceipts } from './split-receipts.js';
import { SPLIT_INVOICE_SCHEMAS, splitInvoiceRoutes } from './split-invoices.js';

/**
 * Insurance (BE-28, #187), first slice behind the `insurance` switch: the payers (insurers, TPAs,
 * corporates) with their plans and rate agreements, a patient's policies and pre-authorizations.
 * Claims, split billing and corporate credit follow (`CLAUDE.md` in this folder).
 */
export const insuranceFeature: FastifyPluginAsync = async (app) => {
  app.permissions.register('insurance', INSURANCE_PERMISSIONS);
  app.links.register('claim', 'claim_link_owner'); // migration 0158
  for (const schema of [
    ...INSURANCE_SCHEMAS,
    ...CLAIM_SCHEMAS,
    ...CREDIT_SCHEMAS,
    ...CLAIM_EXPORT_SCHEMAS,
    ...CLAIM_FILE_SCHEMAS,
    ...SPLIT_INVOICE_SCHEMAS,
  ])
    app.addSchema(schema);
  await app.register(mastersRoutes);
  await app.register(coverageRoutes);
  await app.register(splitRoutes);
  await app.register(splitInvoiceRoutes);
  await app.register(claimRoutes);
  await app.register(claimExportRoutes);
  await app.register(claimFileRoutes);
  await app.register(creditRoutes);
  registerClaimMerge(app);
  subscribeToPayerReceipts(app);
  // A split pair is not discarded while a claim to its payer stands on the visit (#1240).
  app.splitHolds.register('claims', claimStands);
  app.visitHolds.register('pre_auths', hasLivePreAuth);
  app.visitHolds.register('claims', hasClaimOn);
};

/** A visit with a pre-authorization asked for or approved is not cancelled (#1245). */
async function hasLivePreAuth(client: pg.ClientBase, encounterId: string): Promise<boolean> {
  const { rowCount } = await client.query(
    `select 1 from pre_auths
     where encounter_id = $1 and status in ('submitted', 'approved') limit 1`,
    [encounterId],
  );
  return (rowCount ?? 0) > 0;
}
