import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { revokePermission, signIn, TENANT_IDS, USER_IDS } from '@/mocks/db';
import { mockOrdersOf } from '@/mocks/handlers/clinical';
import { expectNoAxeViolations } from '@/test/axe';
import { renderApp } from '@/test/render';

// A medicine got outside the hospital (#1264). The clinical mock's prescription rx_h_1 holds 6 of
// paracetamol 500 mg (ord_h_1) and 5 of cetirizine 10 mg.

const HOSPITAL = TENANT_IDS.hospital;
const PARACETAMOL = 'Paracetamol 500 mg (ParaCare)';

const grid = () => screen.getByRole('table', { name: 'Medicines' });
const paracetamol = () => mockOrdersOf('enc_h_1').find((each) => each.id === 'ord_h_1');
const action = (name: string) => within(grid()).getByRole('button', { name });

async function openPrescription() {
  renderApp({ entry: '/pharmacy/prescriptions/rx_h_1' });
  await screen.findByRole('heading', { name: 'Dispense prescription', level: 1 });
  await within(await screen.findByRole('table', { name: 'Medicines' })).findByText(PARACETAMOL);
}

async function mark(reason = 'not_in_stock') {
  await userEvent.click(action(`Obtained outside: ${PARACETAMOL}`));
  const panel = await screen.findByRole('region', {
    name: `${PARACETAMOL} was obtained outside the hospital`,
  });
  await userEvent.selectOptions(
    within(panel).getByRole('combobox', { name: /^Why it was obtained outside/ }),
    reason,
  );
  await userEvent.click(within(panel).getByRole('button', { name: 'Mark as obtained outside' }));
}

describe('obtained outside at the pharmacy', () => {
  it('asks why, marks the line so it cannot be dispensed, and undoes it', async () => {
    signIn(USER_IDS.pharmacist, HOSPITAL);
    await openPrescription();
    await userEvent.click(action(`Obtained outside: ${PARACETAMOL}`));
    const panel = await screen.findByRole('region', {
      name: `${PARACETAMOL} was obtained outside the hospital`,
    });
    expect(within(panel).getByRole('heading', { level: 2 })).toHaveFocus();
    await userEvent.click(within(panel).getByRole('button', { name: 'Mark as obtained outside' }));
    expect(await within(panel).findByText('Choose a reason.')).toBeInTheDocument();
    await expectNoAxeViolations(document.body);
    await userEvent.click(within(panel).getByRole('button', { name: 'Close' }));

    await mark();
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('marked as obtained outside'),
    );
    expect(paracetamol()?.obtainedOutside).toMatchObject({ reason: 'not_in_stock' });
    expect(
      await within(grid()).findByText(/^Obtained outside \(not in stock here\)\. Marked/),
    ).toBeInTheDocument();
    expect(action(`Dispense: ${PARACETAMOL}`)).toHaveAttribute('aria-disabled', 'true');
    await expectNoAxeViolations(document.body);

    await userEvent.click(action(`Undo obtained outside: ${PARACETAMOL}`));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('undone'));
    expect(paracetamol()?.obtainedOutside).toBeUndefined();
    await waitFor(() =>
      expect(action(`Dispense: ${PARACETAMOL}`)).not.toHaveAttribute('aria-disabled'),
    );
  });

  it('marks only what is left of a line partly dispensed', async () => {
    await openPrescription();
    await userEvent.click(action(`Dispense: ${PARACETAMOL}`));
    const dispense = await screen.findByRole('region', { name: `Dispense ${PARACETAMOL}` });
    const batch = await within(dispense).findByRole('textbox', { name: /^Batch PCM25B/ });
    await userEvent.clear(batch);
    await userEvent.click(within(dispense).getByRole('button', { name: 'Dispense' }));
    await waitFor(() => expect(paracetamol()?.status).toBe('in_progress'));
    await waitFor(() =>
      expect(action(`Mark complete: ${PARACETAMOL}`)).not.toHaveAttribute('aria-disabled'),
    );

    await userEvent.click(action(`Obtained outside: ${PARACETAMOL}`));
    expect(await screen.findByText(/The 2 units left are marked/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await mark('cost');
    expect(
      await within(grid()).findByText(/^2 units obtained outside \(cost\)\. Marked/),
    ).toBeInTheDocument();
    expect(paracetamol()?.obtainedOutside).toMatchObject({ quantity: 2 });
    expect(action(`Mark complete: ${PARACETAMOL}`)).toHaveAttribute('aria-disabled', 'true');
  });

  it('lists a marked prescription under Obtained outside', async () => {
    await openPrescription();
    await mark();
    await within(grid()).findByText(/^Obtained outside [(]/);
    await userEvent.click(screen.getByRole('link', { name: 'Back to the pharmacy queue' }));
    expect(await screen.findByText('1 of 2 to dispense')).toBeInTheDocument();
    await userEvent.selectOptions(
      screen.getByRole('combobox', { name: 'Show' }),
      'Obtained outside',
    );
    const queue = screen.getByRole('table', { name: 'Pharmacy' });
    await waitFor(() =>
      expect(within(queue).getByRole('button', { name: /^View: / })).toBeInTheDocument(),
    );
    // The other medicine is still to dispense, and the row says so.
    expect(within(queue).getByText('Not started')).toBeInTheDocument();
    await expectNoAxeViolations(document.body);
  });

  it('offers it only with dispense:markOutside', async () => {
    revokePermission(HOSPITAL, 'admin', 'dispense:markOutside');
    await openPrescription();
    expect(
      within(grid()).queryByRole('button', { name: `Obtained outside: ${PARACETAMOL}` }),
    ).toBeNull();
  });
});
