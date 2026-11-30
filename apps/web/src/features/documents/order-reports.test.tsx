import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  revokePermission,
  setRolePermissions,
  setTenantFeature,
  signIn,
  TENANT_IDS,
  USER_IDS,
} from '@/mocks/db';
import { markMockOutside, mockOrdersOf } from '@/mocks/handlers/clinical';
import { blockMockDocument, mockDocumentAudit } from '@/mocks/handlers/documents';
import { expectNoAxeViolations } from '@/test/axe';
import { renderApp } from '@/test/render';

// The outside report of an order obtained outside (#1251), beside the order on the consultation.
// `ord_h_lab_1` is a complete blood count of pth_00001 in the open enc_h_1.

const HOSPITAL = TENANT_IDS.hospital;
const TEST = 'Complete blood count';
const ADD = `Add outside report, ${TEST}`;

async function openConsultation({ marked = true } = {}) {
  if (marked) markMockOutside('ord_h_lab_1', 'cost');
  renderApp({ entry: '/encounters/enc_h_1' });
  const heading = await screen.findByRole('heading', { name: 'Lab orders', level: 2 });
  const panel = heading.closest('section') as HTMLElement;
  await within(panel).findByText(TEST);
  return panel;
}

async function attach(panel: HTMLElement, name = 'cbc-report') {
  await userEvent.click(await within(panel).findByRole('button', { name: ADD }));
  const dialog = await screen.findByRole('dialog', { name: ADD });
  expect(within(dialog).queryByRole('combobox', { name: /^Category/ })).toBeNull();
  await userEvent.upload(
    within(dialog).getByLabelText('File'),
    new File(['%PDF-1.4 hello'], `${name}.pdf`, { type: 'application/pdf' }),
  );
  await userEvent.click(within(dialog).getByRole('button', { name: 'Upload' }));
}

describe('the outside report of an order', () => {
  it('attaches a report beside the order, shows it received and opens it', async () => {
    const panel = await openConsultation();
    await attach(panel);

    expect(await within(panel).findByText('Report received: cbc-report')).toBeInTheDocument();
    expect(within(panel).getByText(/cbc-report was uploaded/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(within(panel).getByRole('button', { name: ADD })).toHaveFocus());
    await expectNoAxeViolations();

    const before = mockDocumentAudit(HOSPITAL).filter((one) => one.action === 'export').length;
    await userEvent.click(
      within(panel).getByRole('button', { name: `Open report cbc-report, ${TEST}` }),
    );
    expect(await within(panel).findByText('Opened cbc-report.')).toBeInTheDocument();
    expect(mockDocumentAudit(HOSPITAL).filter((one) => one.action === 'export')).toHaveLength(
      before + 1,
    );
  });

  it('says a blocked file is not a received report', async () => {
    const panel = await openConsultation();
    await attach(panel);
    await within(panel).findByText('Report received: cbc-report');
    blockMockDocument('doc_mock_1', USER_IDS.admin);
    // The list is read again when the next upload settles.
    await attach(panel, 'second');
    expect(
      await within(panel).findByText('Report blocked by the scan: cbc-report'),
    ).toBeInTheDocument();
    expect(
      within(panel).queryByRole('button', { name: `Open report cbc-report, ${TEST}` }),
    ).toBeNull();
  });

  it('says why when the mark was undone meanwhile', async () => {
    const panel = await openConsultation();
    await userEvent.click(await within(panel).findByRole('button', { name: ADD }));
    const dialog = await screen.findByRole('dialog', { name: ADD });
    const order = mockOrdersOf('enc_h_1').find((each) => each.id === 'ord_h_lab_1');
    delete order?.obtainedOutside;
    await userEvent.upload(
      within(dialog).getByLabelText('File'),
      new File(['%PDF-1.4 hello'], 'late.pdf', { type: 'application/pdf' }),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Upload' }));
    expect(
      await within(dialog).findByText(/no longer marked as obtained outside/),
    ).toBeInTheDocument();
    await expectNoAxeViolations();

    // Closing reads the orders again: the mark and the button go, and focus is not lost.
    await userEvent.click(within(dialog).getAllByRole('button', { name: 'Close' })[0]!);
    await waitFor(() => expect(within(panel).queryByRole('button', { name: ADD })).toBeNull());
    await waitFor(() => expect(document.body).not.toHaveFocus());
  });

  it('is not offered for an order that is not obtained outside', async () => {
    const panel = await openConsultation({ marked: false });
    expect(within(panel).queryByRole('button', { name: ADD })).toBeNull();
  });

  it('offers no upload without document:upload', async () => {
    revokePermission(HOSPITAL, 'admin', 'document:upload');
    const panel = await openConsultation();
    await within(panel).findByText(/^Obtained outside \(/);
    expect(within(panel).queryByRole('button', { name: ADD })).toBeNull();
  });

  it('shows nothing without document:read', async () => {
    revokePermission(HOSPITAL, 'admin', 'document:read');
    const panel = await openConsultation();
    await within(panel).findByText(/^Obtained outside \(/);
    expect(within(panel).queryByRole('button', { name: ADD })).toBeNull();
  });

  it('shows nothing with the documents switch off', async () => {
    setTenantFeature(HOSPITAL, 'documents', false);
    const panel = await openConsultation();
    await within(panel).findByText(/^Obtained outside \(/);
    expect(within(panel).queryByRole('button', { name: ADD })).toBeNull();
  });

  it('never shows one hospital’s report in another', async () => {
    const panel = await openConsultation();
    await attach(panel);
    await within(panel).findByText('Report received: cbc-report');
    cleanup();
    setTenantFeature(TENANT_IDS.clinic, 'documents', true);
    setRolePermissions(TENANT_IDS.clinic, 'doctor', [{ permission: 'document:read' }]);
    signIn(USER_IDS.doctor, TENANT_IDS.clinic);
    // The same ids asked for in the other hospital: there is no such patient there.
    const answer = await fetch(
      new URL('/api/patients/pth_00001/documents?orderId=ord_h_lab_1', window.location.origin),
    );
    expect(answer.status).toBe(404);
  });

  it('keeps the report of a cancelled order, offering no other', async () => {
    markMockOutside('ord_h_lab_1', 'cost');
    const panel = await openConsultation({ marked: false });
    await attach(panel);
    await within(panel).findByText('Report received: cbc-report');
    await userEvent.click(within(panel).getByRole('button', { name: `Cancel order: ${TEST}` }));
    await userEvent.type(
      within(panel).getByRole('textbox', { name: new RegExp(`${TEST}`) }),
      'Not needed',
    );
    await userEvent.click(within(panel).getByRole('button', { name: 'Cancel the order' }));
    await waitFor(() => expect(within(panel).queryByRole('button', { name: ADD })).toBeNull());
    expect(within(panel).getByText('Report received: cbc-report')).toBeInTheDocument();
  });
});
