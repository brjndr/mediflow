import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  grantPermission,
  revokePermission,
  setRolePermissions,
  setTenantFeature,
  signIn,
  TENANT_IDS,
  USER_IDS,
} from '@/mocks/db';
import { server } from '@/mocks/node';
import { expectNoAxeViolations } from '@/test/axe';
import { renderApp } from '@/test/render';

// Typing in a paper visit's diagnosis from its scanned OPD sheet (#1308). The mock's hospital
// and its clinic each have one sheet waiting.

const HOSPITAL = TENANT_IDS.hospital;
const CLINIC = TENANT_IDS.clinic;
const VIEW = 'OPD sheets to type in';

async function openList() {
  renderApp({ entry: '/records/coding' });
  await screen.findByRole('table', { name: 'Coding queue' });
  await userEvent.selectOptions(screen.getByLabelText('Show'), VIEW);
  return screen.findByRole('table', { name: VIEW });
}

const refuse = (status: number, code: string) =>
  HttpResponse.json({ error: { code, message: 'no', requestId: 'r' } }, { status });

async function typeAndSave(dialog: HTMLElement) {
  await userEvent.type(
    within(dialog).getByRole('textbox', { name: /Diagnosis 1 as written/ }),
    'Anaemia',
  );
  await userEvent.click(within(dialog).getByRole('button', { name: 'Save diagnosis' }));
}

async function openDialog() {
  const table = await openList();
  await userEvent.click(await within(table).findByRole('button', { name: /^Type in diagnosis/ }));
  return screen.findByRole('dialog');
}

afterEach(() => vi.unstubAllGlobals());

describe('typing in a diagnosis from an OPD sheet', () => {
  it('saves what is typed, takes the visit off the list and queues it for a code', async () => {
    const table = await openList();
    await within(table).findByRole('button', { name: /^Type in diagnosis/ });
    await expectNoAxeViolations();
    await userEvent.click(within(table).getByRole('button', { name: /^Type in diagnosis/ }));
    const dialog = await screen.findByRole('dialog');
    await expectNoAxeViolations();
    await userEvent.type(
      within(dialog).getByRole('textbox', { name: /Diagnosis 1 as written/ }),
      'Acute gastritis',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add another diagnosis' }));
    await userEvent.type(
      within(dialog).getByRole('textbox', { name: /Diagnosis 2 as written/ }),
      'Anaemia',
    );
    await userEvent.selectOptions(
      within(dialog).getByLabelText('Certainty of diagnosis 2'),
      'Provisional',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save diagnosis' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByText('No OPD sheet is waiting to be typed in.')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/waiting for a code/);

    await userEvent.selectOptions(screen.getByLabelText('Show'), 'Waiting for a code');
    const queue = await screen.findByRole('table', { name: 'Coding queue' });
    expect(
      await within(queue).findByText('Acute gastritis (typed from the OPD sheet)'),
    ).toBeInTheDocument();
    expect(within(queue).getByText('Anaemia (typed from the OPD sheet)')).toBeInTheDocument();
  });

  it('asks for the words, and moves focus on when a row is removed', async () => {
    const dialog = await openDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save diagnosis' }));
    const first = within(dialog).getByRole('textbox', { name: /Diagnosis 1 as written/ });
    await waitFor(() => expect(first).toHaveAttribute('aria-invalid', 'true'));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add another diagnosis' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove diagnosis 2' }));
    expect(within(dialog).getByRole('button', { name: 'Add another diagnosis' })).toHaveFocus();
    expect(within(dialog).queryByRole('textbox', { name: /Diagnosis 2/ })).not.toBeInTheDocument();
  });

  it('opens the chosen sheet through a signed link', async () => {
    const open = vi.fn();
    vi.stubGlobal('open', open);
    const dialog = await openDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Open sheet' }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith(
        expect.stringContaining('/document-files/doc_h_1'),
        '_blank',
        'noopener,noreferrer',
      ),
    );
  });

  it.each([
    [409, 'already_recorded', /already has a diagnosis/],
    [409, 'patient_merged', /merged into another/],
    [422, 'sheet_not_readable', /can no longer be read/],
  ])('says why a save was refused (%i %s)', async (status, code, words) => {
    server.use(
      http.post('*/api/records/opd-sheets/:encounterId/diagnoses', () => refuse(status, code)),
    );
    const dialog = await openDialog();
    await typeAndSave(dialog);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(words);
  });

  it('keeps the focus on the screen when the row left while the dialog was open', async () => {
    const dialog = await openDialog();
    server.use(
      http.post('*/api/records/opd-sheets/:encounterId/diagnoses', () =>
        refuse(409, 'already_recorded'),
      ),
      http.get('*/api/records/opd-sheets', () =>
        HttpResponse.json({ items: [], nextCursor: null, total: 0 }),
      ),
    );
    await typeAndSave(dialog);
    await within(dialog).findByRole('alert');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveFocus());
  });

  it('sends the same key when the same words are saved again', async () => {
    const keys: (string | null)[] = [];
    server.use(
      http.post('*/api/records/opd-sheets/:encounterId/diagnoses', ({ request }) => {
        keys.push(request.headers.get('Idempotency-Key'));
        return refuse(500, 'internal_error');
      }),
    );
    const dialog = await openDialog();
    await typeAndSave(dialog);
    await within(dialog).findByRole('alert');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save diagnosis' }));
    await waitFor(() => expect(keys).toHaveLength(2));
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  it('stops at ten diagnoses and says so, with the new field focused', async () => {
    const dialog = await openDialog();
    const add = within(dialog).getByRole('button', { name: 'Add another diagnosis' });
    for (let row = 2; row <= 10; row += 1) await userEvent.click(add);
    expect(within(dialog).getByRole('textbox', { name: /Diagnosis 10 as written/ })).toHaveFocus();
    expect(add).toHaveAttribute('aria-disabled', 'true');
    expect(within(dialog).getByText(/Up to 10 diagnoses/)).toBeInTheDocument();
    await userEvent.click(add);
    expect(within(dialog).queryByRole('textbox', { name: /Diagnosis 11/ })).toBeNull();
  });

  it('says when the sheet cannot be opened', async () => {
    server.use(
      http.get('*/api/documents/:documentId/download-url', () => refuse(409, 'document_blocked')),
    );
    const dialog = await openDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Open sheet' }));
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
  });

  it('offers to try again when the list cannot be read', async () => {
    server.use(http.get('*/api/records/opd-sheets', () => refuse(403, 'forbidden')));
    renderApp({ entry: '/records/coding' });
    await screen.findByRole('table', { name: 'Coding queue' });
    await userEvent.selectOptions(screen.getByLabelText('Show'), VIEW);
    expect(await screen.findByRole('button', { name: /try again|retry/i })).toBeInTheDocument();
  });

  it.each(['clinical', 'documents'])('is not offered with the %s module off', async (flag) => {
    setTenantFeature(HOSPITAL, flag, false);
    renderApp({ entry: '/records/coding' });
    await screen.findByRole('table', { name: 'Coding queue' });
    expect(screen.queryByRole('option', { name: VIEW })).not.toBeInTheDocument();
  });

  it('is not offered when diagnoses are seen only for own visits', async () => {
    setRolePermissions(HOSPITAL, 'admin', [
      ...['medicalRecord:read', 'medicalRecord:transcribe', 'document:read'].map((permission) => ({
        permission,
      })),
      { permission: 'diagnosis:read', scope: 'own' },
    ] as Parameters<typeof setRolePermissions>[2]);
    renderApp({ entry: '/records/coding' });
    await screen.findByRole('table', { name: 'Coding queue' });
    expect(screen.queryByRole('option', { name: VIEW })).not.toBeInTheDocument();
  });

  it.each(['medicalRecord:transcribe', 'diagnosis:read', 'document:read'] as const)(
    'is not offered without %s',
    async (permission) => {
      revokePermission(HOSPITAL, 'admin', permission);
      renderApp({ entry: '/records/coding' });
      await screen.findByRole('table', { name: 'Coding queue' });
      expect(screen.queryByRole('option', { name: VIEW })).not.toBeInTheDocument();
    },
  );

  it('shows another hospital only its own visits, to a role granted the permissions', async () => {
    setTenantFeature(CLINIC, 'records', true);
    setTenantFeature(CLINIC, 'documents', true);
    for (const permission of [
      'medicalRecord:read',
      'medicalRecord:transcribe',
      'diagnosis:read',
      'document:read',
    ] as const) {
      grantPermission(CLINIC, 'doctor', permission);
    }
    signIn(USER_IDS.doctor, CLINIC);
    const table = await openList();
    expect(await within(table).findByText('Clinic Doctor')).toBeInTheDocument();
    expect(within(table).queryByText('Sample Doctor')).not.toBeInTheDocument();
  });
});
