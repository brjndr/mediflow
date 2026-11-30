import type pg from 'pg';
import { insertDiagnosis } from './repository.js';

/**
 * A diagnosis typed in from the scanned OPD sheet of a paper visit (#1308), for the medical
 * records desk, which holds the sheet and checks the caller. The one thing added to a visit that
 * is closed: the paper was written while it was open. Only a closed OPD visit, and only while no
 * diagnosis stands on it, decided with the visit locked, so two people never type one sheet twice.
 */
export async function lockVisitToTranscribe(
  client: pg.ClientBase,
  encounterId: string,
): Promise<{ patientId: string; hasDiagnosis: boolean } | null> {
  const { rows } = await client.query<{ patient_id: string }>(
    `select patient_id from encounters
      where id = $1 and type = 'opd' and status = 'closed' for update`,
    [encounterId],
  );
  const visit = rows[0];
  if (!visit) return null;
  // Its own statement, so it sees what the last holder of the lock committed.
  const { rowCount } = await client.query(
    'select 1 from encounter_diagnoses where encounter_id = $1 and retracted_at is null limit 1',
    [encounterId],
  );
  return { patientId: visit.patient_id, hasDiagnosis: (rowCount ?? 0) > 0 };
}

/** Text only: a code is given in the coding queue. The caller holds the visit's lock. */
export function insertTranscribedDiagnosis(
  client: pg.ClientBase,
  diagnosis: {
    encounterId: string;
    patientId: string;
    sheetId: string;
    text: string;
    kind: 'provisional' | 'final';
  },
  userId: string,
): Promise<string> {
  return insertDiagnosis(client, { ...diagnosis, code: null }, userId);
}
