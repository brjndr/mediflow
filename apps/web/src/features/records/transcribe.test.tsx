import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  grantPermission,
  revokePermission,
  setTenantFeature,
  signIn,
  TENANT_IDS,
  USER_IDS,
} from '@/mocks/db';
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
