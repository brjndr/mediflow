import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { revokePermission, setTenantFeature, TENANT_IDS } from '@/mocks/db';
import { mockOrdersOf } from '@/mocks/handlers/clinical';
import { mockPatient } from '@/mocks/handlers/patients';
import { expectNoAxeViolations } from '@/test/axe';
import { renderApp } from '@/test/render';

// Orders obtained outside the hospital (#1263), from the laboratory worklist and from the
// consultation. `ord_h_lab_1` is a complete blood count of pth_00001 in the open enc_h_1, whose
// prescription has Paracetamol as its first line (`ord_h_1`).

const HOSPITAL = TENANT_IDS.hospital;
const LIST = 'Laboratory worklist';
const TEST = 'Complete blood count';
const MEDICINE = 'Paracetamol 500 mg (ParaCare)';
const SUBMIT = { name: 'Mark as obtained outside' };

const first = () => mockPatient(HOSPITAL, 'pth_00001')?.name ?? '';
const grid = () => screen.getByRole('table', { name: LIST });
const order = (id = 'ord_h_lab_1') => mockOrdersOf('enc_h_1').find((each) => each.id === id);
const stage = (name: string) =>
  userEvent.selectOptions(screen.getByRole('combobox', { name: 'Stage' }), name);
const rowMark = () =>
  within(grid()).getByRole('button', { name: `Obtained outside: ${first()}, ${TEST}` });

async function openWorklist() {
  renderApp({ entry: '/lab' });
  await screen.findByRole('heading', { name: LIST, level: 1 });
  await within(grid()).findByText(first());
}

/** Collects the sample behind the open screen, as another desk would. */
const collectBehind = () =>
  fetch(new URL('/api/lab/orders/ord_h_lab_1/samples', window.location.origin), {
    method: 'POST',
    headers: { 'Idempotency-Key': crypto.randomUUID() },
  });

describe('obtained outside, from the laboratory', () => {
  it('asks why, takes the order off the worklist, and undoes it from its own stage', async () => {
    await openWorklist();
    await userEvent.click(rowMark());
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
    expect(order()).toMatchObject({
      status: 'placed',
      obtainedOutside: { reason: 'not_offered' },
    });
    await waitFor(() => expect(within(grid()).queryByText(TEST)).toBeNull());

    await stage('Obtained outside');
    expect(
      await within(grid()).findByText(/^Obtained outside \(not offered here\), marked/),
    ).toBeInTheDocument();
    await expectNoAxeViolations(document.body);
    await userEvent.click(
      within(grid()).getByRole('button', { name: `Undo obtained outside: ${first()}, ${TEST}` }),
    );
    expect(
      await screen.findByText(new RegExp(`${TEST} is back to be collected`)),
    ).toBeInTheDocument();
    expect(order()?.obtainedOutside).toBeUndefined();
    await stage('To collect');
    expect(await within(grid()).findByText(TEST)).toBeInTheDocument();
  });

  it('says when a sample was collected meanwhile, with nothing more to send', async () => {
    await openWorklist();
    await userEvent.click(rowMark());
    const panel = await screen.findByRole('region', { name: `Obtained outside: ${TEST}` });
    await collectBehind();
    await userEvent.selectOptions(within(panel).getByRole('combobox', { name: /^Why/ }), 'cost');
    await userEvent.click(within(panel).getByRole('button', SUBMIT));
    const alert = await within(panel).findByRole('alert');
    expect(alert).toHaveTextContent('A sample was collected meanwhile. Reject it first.');
    await waitFor(() => expect(alert).toHaveFocus());
    expect(within(panel).queryByRole('button', SUBMIT)).toBeNull();
    expect(order()?.obtainedOutside).toBeUndefined();
  });

  it('offers neither action without the permission', async () => {
    revokePermission(HOSPITAL, 'admin', 'labSample:markOutside');
    await openWorklist();
    expect(within(grid()).queryByRole('button', { name: /^Obtained outside:/ })).toBeNull();
    expect(
      within(grid()).getByRole('button', { name: `Collect sample: ${first()}, ${TEST}` }),
    ).toBeInTheDocument();
  });
});

async function openConsultation() {
  renderApp({ entry: '/encounters/enc_h_1' });
  await screen.findByRole('heading', { name: 'Consultation', level: 1 });
}

const section = async (name: string) =>
  (await screen.findByRole('heading', { name, level: 2 })).closest('section') as HTMLElement;

describe('obtained outside, from the consultation', () => {
  it('marks an order with a reason, says so in words, and undoes it', async () => {
    await openConsultation();
    const lab = await section('Lab orders');
    await userEvent.click(
      await within(lab).findByRole('button', { name: `Obtained outside: ${TEST}` }),
    );
    expect(
      await within(lab).findByRole('heading', {
        name: `${TEST} was obtained outside the hospital`,
      }),
    ).toHaveFocus();
    await userEvent.selectOptions(
      within(lab).getByRole('combobox', { name: /was obtained outside/ }),
      "patient's choice",
    );
    await userEvent.click(within(lab).getByRole('button', SUBMIT));
    expect(await within(lab).findByText('Marked as obtained outside.')).toBeInTheDocument();
    expect(order()?.obtainedOutside?.reason).toBe('patient_choice');
    expect(
      await within(lab).findByText(/^Obtained outside \(patient's choice\)\. Marked/),
    ).toBeInTheDocument();
    await expectNoAxeViolations(document.body);

    await userEvent.click(
      within(lab).getByRole('button', { name: `Undo obtained outside: ${TEST}` }),
    );
    expect(await within(lab).findByText(/^Mark undone/)).toBeInTheDocument();
    expect(order()?.obtainedOutside).toBeUndefined();
    expect(await within(lab).findByText('Ordered, waiting for the laboratory')).toBeInTheDocument();
  });

  it('says a sample stands in the way', async () => {
    await openConsultation();
    const lab = await section('Lab orders');
    await within(lab).findByText(TEST);
    await collectBehind();
    await userEvent.click(within(lab).getByRole('button', { name: `Obtained outside: ${TEST}` }));
    await userEvent.selectOptions(
      await within(lab).findByRole('combobox', { name: /was obtained outside/ }),
      'cost',
    );
    await userEvent.click(within(lab).getByRole('button', SUBMIT));
    expect(await within(lab).findByRole('alert')).toHaveTextContent(
      'The laboratory has to reject the sample first.',
    );
    expect(within(lab).queryByRole('button', SUBMIT)).toBeNull();
  });

  it('offers nothing without order:markOutside', async () => {
    revokePermission(HOSPITAL, 'admin', 'order:markOutside');
    await openConsultation();
    const lab = await section('Lab orders');
    await within(lab).findByText(TEST);
    expect(within(lab).queryByRole('button', { name: /^Obtained outside/ })).toBeNull();
  });

  it('offers no mark on a medicine while the pharmacy is on', async () => {
    await openConsultation();
    const prescriptions = await section('Prescriptions');
    await within(prescriptions).findByText(MEDICINE);
    expect(within(prescriptions).queryByRole('button', { name: /^Obtained outside/ })).toBeNull();
  });

  it('marks and undoes a medicine line while the pharmacy is off', async () => {
    setTenantFeature(HOSPITAL, 'pharmacy', false);
    await openConsultation();
    const prescriptions = await section('Prescriptions');
    await userEvent.click(
      await within(prescriptions).findByRole('button', {
        name: `Obtained outside: ${MEDICINE}`,
      }),
    );
    await userEvent.selectOptions(
      await within(prescriptions).findByRole('combobox', { name: /was obtained outside/ }),
      'not in stock here',
    );
    await userEvent.click(within(prescriptions).getByRole('button', SUBMIT));
    expect(
      await within(prescriptions).findByText(/^Obtained outside \(not in stock here\)/),
    ).toBeInTheDocument();
    expect(order('ord_h_1')?.obtainedOutside?.reason).toBe('not_in_stock');
    await userEvent.click(
      within(prescriptions).getByRole('button', { name: `Undo obtained outside: ${MEDICINE}` }),
    );
    await waitFor(() => expect(order('ord_h_1')?.obtainedOutside).toBeUndefined());
  });
});
