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
import { finishMockScan } from '@/mocks/handlers/documents';
import { mockPatient } from '@/mocks/handlers/patients';
import { expectNoAxeViolations } from '@/test/axe';
import { renderApp } from '@/test/render';

// The outside report on the "Obtained outside" stage of the laboratory and radiology worklists
// (#1311). Both orders are of pth_00001 in the open enc_h_1.

const HOSPITAL = TENANT_IDS.hospital;
const WORKLISTS = [
  {
    entry: '/lab',
    list: 'Laboratory worklist',
    order: 'ord_h_lab_1',
    test: 'Complete blood count',
  },
  { entry: '/radiology', list: 'Radiology worklist', order: 'ord_h_img_1', test: 'Chest X-ray' },
];

const patient = () => mockPatient(HOSPITAL, 'pth_00001')?.name ?? '';

async function openOutsideStage({ entry, list }: (typeof WORKLISTS)[number]) {
  renderApp({ entry });
  await screen.findByRole('heading', { name: list, level: 1 });
  await userEvent.selectOptions(
    screen.getByRole('combobox', { name: 'Stage' }),
    'Obtained outside',
  );
  const grid = screen.getByRole('table', { name: list });
  await within(grid).findByText(/^Obtained outside \(/);
  return grid;
}

describe.each(WORKLISTS)('the outside report on the $list', (worklist) => {
  const add = () => `Add outside report, ${patient()}, ${worklist.test}`;
  const link = () => `Link uploaded report, ${patient()}, ${worklist.test}`;

  async function attach(grid: HTMLElement) {
    await userEvent.click(await within(grid).findByRole('button', { name: add() }));
    const dialog = await screen.findByRole('dialog', { name: add() });
    await userEvent.upload(
      within(dialog).getByLabelText('File'),
      new File(['%PDF-1.4 hello'], 'outside-result.pdf', { type: 'application/pdf' }),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Upload' }));
  }

  it('attaches a report and shows it received', async () => {
    markMockOutside(worklist.order, 'cost');
    const grid = await openOutsideStage(worklist);
    await attach(grid);
    expect(await within(grid).findByText('Report received: outside-result')).toBeInTheDocument();
    expect(
      within(grid).getByRole('button', {
        name: `Open report outside-result, ${patient()}, ${worklist.test}`,
      }),
    ).toBeInTheDocument();
    await expectNoAxeViolations(document.body);
  });

  it('says the list was read again when the mark was undone meanwhile', async () => {
    markMockOutside(worklist.order, 'cost');
    const grid = await openOutsideStage(worklist);
    await userEvent.click(await within(grid).findByRole('button', { name: add() }));
    const dialog = await screen.findByRole('dialog', { name: add() });
    delete mockOrdersOf('enc_h_1').find((each) => each.id === worklist.order)?.obtainedOutside;
    await userEvent.upload(
      within(dialog).getByLabelText('File'),
      new File(['%PDF-1.4 hello'], 'late.pdf', { type: 'application/pdf' }),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Upload' }));
    await within(dialog).findByText(/no longer marked as obtained outside/);
    await userEvent.click(within(dialog).getAllByRole('button', { name: 'Close' })[0]!);
    const said = await screen.findByText(/The order changed\. The worklist was read again\./);
    await waitFor(() => expect(within(grid).queryByText(worklist.test)).toBeNull());
    await waitFor(() => expect(said.closest('[role="status"]')).toHaveFocus());
  });

  /** A report already linked to the order, as from the consultation. */
  async function linked() {
    const url = new URL('/api/patients/pth_00001/documents', window.location.origin);
    const answer = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': worklist.order },
      body: JSON.stringify({
        category: 'outside_report',
        title: 'outside-result',
        fileName: 'outside-result.pdf',
        contentType: 'application/pdf',
        size: 10,
        orderId: worklist.order,
      }),
    });
    const { document } = (await answer.json()) as { document: { id: string } };
    finishMockScan(document.id);
  }

  it.each(['document:upload', 'order:read'])(
    'shows the report but offers no upload or link without %s',
    async (permission) => {
      markMockOutside(worklist.order, 'cost');
      await linked();
      revokePermission(HOSPITAL, 'admin', permission);
      const grid = await openOutsideStage(worklist);
      expect(await within(grid).findByText('Report received: outside-result')).toBeInTheDocument();
      expect(within(grid).queryByRole('button', { name: add() })).toBeNull();
      expect(within(grid).queryByRole('button', { name: link() })).toBeNull();
    },
  );

  it('shows nothing of a report without document:read', async () => {
    markMockOutside(worklist.order, 'cost');
    revokePermission(HOSPITAL, 'admin', 'document:read');
    const grid = await openOutsideStage(worklist);
    expect(within(grid).queryByRole('button', { name: add() })).toBeNull();
    expect(within(grid).queryByRole('button', { name: link() })).toBeNull();
  });

  it('never shows one hospital’s report in another', async () => {
    markMockOutside(worklist.order, 'cost');
    const grid = await openOutsideStage(worklist);
    await attach(grid);
    await within(grid).findByText('Report received: outside-result');
    cleanup();
    for (const flag of ['documents', 'laboratory', 'radiology']) {
      setTenantFeature(TENANT_IDS.clinic, flag, true);
    }
    setRolePermissions(TENANT_IDS.clinic, 'doctor', [
      { permission: 'document:read' },
      { permission: 'labSample:read' },
      { permission: 'imagingStudy:read' },
    ]);
    signIn(USER_IDS.doctor, TENANT_IDS.clinic);
    renderApp({ entry: worklist.entry });
    await screen.findByRole('heading', { name: worklist.list, level: 1 });
    await userEvent.selectOptions(
      screen.getByRole('combobox', { name: 'Stage' }),
      'Obtained outside',
    );
    await screen.findByText(/obtained outside the hospital|No .*outside/i);
    expect(screen.queryByText(/outside-result/)).toBeNull();
    // The same ids asked for in the other hospital: there is no such patient there.
    const answer = await fetch(
      new URL(
        `/api/patients/pth_00001/documents?orderId=${worklist.order}`,
        window.location.origin,
      ),
    );
    expect(answer.status).toBe(404);
  });
});
