import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { revokePermission, TENANT_IDS } from '@/mocks/db';
import { mockOrdersOf } from '@/mocks/handlers/clinical';
import { mockPatient } from '@/mocks/handlers/patients';
import { mockStudies } from '@/mocks/handlers/radiology';
import { expectNoAxeViolations } from '@/test/axe';
import { renderApp } from '@/test/render';

// Imaging orders obtained outside the hospital (#1265), from radiology's worklist and from the
// consultation. `ord_h_img_1` is a chest X-ray of pth_00001 in the open enc_h_1.

const HOSPITAL = TENANT_IDS.hospital;
const LIST = 'Radiology worklist';
const TEST = 'Chest X-ray';
const ORDER = 'ord_h_img_1';
const SUBMIT = { name: 'Mark as obtained outside' };

const patient = () => mockPatient(HOSPITAL, 'pth_00001')?.name ?? '';
const grid = () => screen.getByRole('table', { name: LIST });
const order = () => mockOrdersOf('enc_h_1').find((each) => each.id === ORDER);
const study = () => mockStudies().find((each) => each.orderId === ORDER);
const stage = (name: string) =>
  userEvent.selectOptions(screen.getByRole('combobox', { name: 'Stage' }), name);
const action = (name: string) =>
  within(grid()).getByRole('button', { name: `${name}: ${patient()}, ${TEST}` });

async function post(path: string, body: unknown) {
  await fetch(new URL(`/api${path}`, window.location.origin), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify(body),
  });
}

/** Books the next slot behind the screen. */
const book = () =>
  post(`/radiology/orders/${ORDER}/schedule`, {
    scheduledAt: new Date((Math.floor(Date.now() / 900_000) + 1) * 900_000).toISOString(),
  });

async function openWorklist() {
  renderApp({ entry: '/radiology' });
  await screen.findByRole('heading', { name: LIST, level: 1 });
}

describe('obtained outside, from radiology', () => {
  it('releases the slot, takes the order off the worklist, and undoes it from its stage', async () => {
    await openWorklist();
    await within(grid()).findByText(patient());
    await book();
    await stage('Scheduled');
    await within(grid()).findByText(patient());
    await userEvent.click(action('Obtained outside'));
    const panel = await screen.findByRole('region', { name: `Obtained outside: ${TEST}` });
    expect(within(panel).getByRole('heading', { level: 2 })).toHaveFocus();
    await userEvent.click(within(panel).getByRole('button', SUBMIT));
    expect(await within(panel).findByText('Choose a reason.')).toBeInTheDocument();
    expect(order()?.obtainedOutside).toBeUndefined();
    await expectNoAxeViolations(document.body);

    await userEvent.selectOptions(
      within(panel).getByRole('combobox', { name: /^Why it is done outside/ }),
      'not offered here',
    );
    await userEvent.click(within(panel).getByRole('button', SUBMIT));
    expect(
      await screen.findByText(new RegExp(`${TEST} marked as obtained outside`)),
    ).toBeInTheDocument();
    expect(order()?.obtainedOutside?.reason).toBe('not_offered');
    expect(study()?.scheduledAt).toBeUndefined();
    await waitFor(() => expect(within(grid()).queryByText(TEST)).toBeNull());

    await stage('Obtained outside');
    expect(
      await within(grid()).findByText(/^Obtained outside \(not offered here\), marked/),
    ).toBeInTheDocument();
    await expectNoAxeViolations(document.body);
    await userEvent.click(action('Undo obtained outside'));
    expect(
      await screen.findByText(new RegExp(`${TEST} is back to be scheduled`)),
    ).toBeInTheDocument();
    expect(order()?.obtainedOutside).toBeUndefined();
    await stage('To schedule');
    expect(await within(grid()).findByText(TEST)).toBeInTheDocument();
  });

  it('says when it was marked meanwhile, with nothing more to send', async () => {
    await openWorklist();
    await within(grid()).findByText(patient());
    await userEvent.click(action('Obtained outside'));
    const panel = await screen.findByRole('region', { name: `Obtained outside: ${TEST}` });
    await post(`/radiology/orders/${ORDER}/outside`, { reason: 'cost' });
    await userEvent.selectOptions(within(panel).getByRole('combobox', { name: /^Why/ }), 'cost');
    await userEvent.click(within(panel).getByRole('button', SUBMIT));
    const alert = await within(panel).findByRole('alert');
    expect(alert).toHaveTextContent('Someone marked it as obtained outside meanwhile.');
    await waitFor(() => expect(alert).toHaveFocus());
    expect(within(panel).queryByRole('button', SUBMIT)).toBeNull();
  });

  it('offers nothing without the permission', async () => {
    revokePermission(HOSPITAL, 'admin', 'imagingStudy:markOutside');
    await openWorklist();
    await within(grid()).findByText(patient());
    expect(within(grid()).queryByRole('button', { name: /^Obtained outside:/ })).toBeNull();
    expect(action('Schedule')).toBeInTheDocument();
  });
});

describe('an imaging order, from the consultation', () => {
  it('is marked with radiology on, releasing its slot', async () => {
    renderApp({ entry: '/encounters/enc_h_1' });
    await screen.findByRole('heading', { name: 'Consultation', level: 1 });
    await book();
    const section = (
      await screen.findByRole('heading', { name: 'Imaging orders', level: 2 })
    ).closest('section') as HTMLElement;
    await userEvent.click(
      await within(section).findByRole('button', { name: `Obtained outside: ${TEST}` }),
    );
    await userEvent.selectOptions(
      await within(section).findByRole('combobox', { name: /was obtained outside/ }),
      'cost',
    );
    await userEvent.click(within(section).getByRole('button', SUBMIT));
    expect(await within(section).findByText('Marked as obtained outside.')).toBeInTheDocument();
    expect(order()?.obtainedOutside?.reason).toBe('cost');
    expect(study()?.scheduledAt).toBeUndefined();
  });
});
