import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import {
  grantPermission,
  setMockMfa,
  setMockRoleMfa,
  setTenantFeature,
  signIn,
  TENANT_IDS,
  USER_IDS,
} from '@/mocks/db';
import { server } from '@/mocks/node';
import { api } from '@/shared/api';
import { expectNoAxeViolations } from '@/test/axe';
import { renderApp } from '@/test/render';
import { box } from './matrix-test-utils';

// The permission screen's authenticator rule (#1193).

const offer = (tenantId: string = TENANT_IDS.hospital) => setTenantFeature(tenantId, 'mfa', true);

const openMatrix = async (roleId = 'doctor', name = 'Doctor') => {
  const app = renderApp({ entry: `/roles/${roleId}` });
  await screen.findByRole('heading', { name: `Permissions of ${name}`, level: 1 });
  return app;
};
const rule = () => screen.getByRole('switch', { name: 'Require an authenticator' });
const noRule = () => screen.queryByRole('switch', { name: 'Require an authenticator' });
const save = () => screen.getByRole('button', { name: 'Save permissions' });
const status = () => screen.getByRole('status');
const roleOf = (roleId: string) =>
  api.GET('/roles/{roleId}', { params: { path: { roleId } } }).then((result) => result.data);
const saveElsewhere = async (change: {
  mfaRequired?: boolean;
  permissions?: { permission: string }[];
}) => {
  const role = await roleOf('doctor');
  await api.PUT('/roles/{roleId}', {
    params: { path: { roleId: 'doctor' } },
    body: { ...change, expectedVersion: role?.version ?? 1 },
  });
};

describe('requiring an authenticator of a role', () => {
  it('is turned on from the keyboard and saved without touching the permissions', async () => {
    offer();
    await openMatrix();
    const before = await roleOf('doctor');
    expect(rule()).not.toBeChecked();

    rule().focus();
    await userEvent.keyboard(' ');
    expect(rule()).toBeChecked();
    expect(status()).toHaveTextContent('1 unsaved change.');
    await userEvent.click(save());

    await waitFor(() => expect(status()).toHaveTextContent('Saved the permissions of Doctor.'));
    const after = await roleOf('doctor');
    expect(after?.mfaRequired).toBe(true);
    expect(after?.permissions).toEqual(before?.permissions);
  });

  it('goes back with the rest when the changes are discarded', async () => {
    offer();
    await openMatrix();

    await userEvent.click(rule());
    await userEvent.click(screen.getByRole('button', { name: 'Discard changes' }));

    expect(rule()).not.toBeChecked();
    expect(status()).toHaveTextContent('No changes.');
  });

  it('is not shown while the hospital does not offer the authenticator', async () => {
    await openMatrix();

    expect(noRule()).toBeNull();
  });

  it('can still be taken away when the hospital stopped offering it', async () => {
    offer();
    await saveElsewhere({ mfaRequired: true });
    setTenantFeature(TENANT_IDS.hospital, 'mfa', false);
    await openMatrix();

    expect(rule()).toBeChecked();
    expect(rule()).toHaveAccessibleDescription(/turned off for this hospital/);
    await userEvent.click(rule());
    await userEvent.click(save());

    await waitFor(() => expect(status()).toHaveTextContent('Saved'));
    expect((await roleOf('doctor'))?.mfaRequired).toBe(false);
  });

  it('warns someone without an authenticator who requires it of their own role', async () => {
    offer();
    await openMatrix('admin', 'Admin');
    expect(screen.queryByText(/you have no authenticator/)).toBeNull();

    await userEvent.click(rule());

    expect(rule()).toHaveAccessibleDescription(/you have no authenticator/);
  });

  it('cannot be changed with role:read alone', async () => {
    offer();
    grantPermission(TENANT_IDS.hospital, 'doctor', 'role:read');
    signIn(USER_IDS.doctor, TENANT_IDS.hospital);
    await openMatrix();

    expect(rule()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(rule());
    expect(rule()).not.toBeChecked();
  });

  it('takes what someone else saved when this person did not move the switch', async () => {
    offer();
    await openMatrix();
    await userEvent.click(box('patient:delete'));
    await saveElsewhere({ mfaRequired: true });

    // Only the rule changed meanwhile, so the permissions are saved at once and it stays.
    await userEvent.click(save());

    await waitFor(() => expect(status()).toHaveTextContent('Saved'));
    expect(rule()).toBeChecked();
    expect((await roleOf('doctor'))?.mfaRequired).toBe(true);
  });

  it('keeps a switch this person moved when someone else changed the permissions', async () => {
    offer();
    await openMatrix();
    await userEvent.click(rule());
    await saveElsewhere({ permissions: [{ permission: 'patient:read' }] });

    await userEvent.click(save());
    await waitFor(() => expect(status()).toHaveTextContent('Someone else changed this role'));
    expect(rule()).toBeChecked();
    await userEvent.click(save());

    await waitFor(() => expect(status()).toHaveTextContent('Saved'));
    const role = await roleOf('doctor');
    expect(role?.mfaRequired).toBe(true);
    expect(role?.permissions.map((g) => g.permission)).toEqual(['patient:read']);
  });

  it('takes a rule saved with other permissions, and does not send it back', async () => {
    offer();
    await openMatrix();
    await userEvent.click(box('patient:delete'));
    await saveElsewhere({ mfaRequired: true, permissions: [{ permission: 'patient:read' }] });

    await userEvent.click(save());

    await waitFor(() => expect(status()).toHaveTextContent('Someone else changed this role'));
    expect(rule()).toBeChecked();
    expect(status()).toHaveTextContent('Someone else');
    await userEvent.click(save());
    await waitFor(() => expect(status()).toHaveTextContent('Saved'));
    expect((await roleOf('doctor'))?.mfaRequired).toBe(true);
  });

  it('shows the saved rule even when the second try after a conflict is refused', async () => {
    offer();
    await openMatrix();
    await userEvent.click(box('patient:delete'));
    await saveElsewhere({ mfaRequired: true });
    let puts = 0;
    server.use(
      http.put('*/api/roles/:roleId', () => {
        puts += 1;
        // The first goes to the mock, which answers the conflict.
        if (puts === 1) return undefined;
        return HttpResponse.json(
          { error: { code: 'last_admin', message: 'Nobody left', requestId: 'r' } },
          { status: 409 },
        );
      }),
    );

    await userEvent.click(save());

    expect(await screen.findByRole('alert')).toHaveTextContent('Nobody would be left');
    expect(rule()).toBeChecked();
    expect(status()).toHaveTextContent('1 unsaved change.');
  });

  it('says why when the authenticator was turned off meanwhile', async () => {
    offer();
    server.use(
      http.put('*/api/roles/:roleId', () =>
        HttpResponse.json(
          { error: { code: 'mfa_not_available', message: 'Off', requestId: 'r' } },
          { status: 409 },
        ),
      ),
    );
    await openMatrix();
    await userEvent.click(rule());
    await userEvent.click(save());

    expect(await screen.findByRole('alert')).toHaveTextContent('turned off for this hospital');
    expect(rule()).toBeChecked();
  });

  it('leads someone who requires it of their own role to set one up', async () => {
    offer();
    await openMatrix('admin', 'Admin');
    await userEvent.click(rule());
    await userEvent.click(save());

    expect(await screen.findByRole('heading', { name: 'Security', level: 1 })).toBeInTheDocument();
  });

  it('is the rule of one hospital', async () => {
    offer();
    offer(TENANT_IDS.clinic);
    await saveElsewhere({ mfaRequired: true });
    grantPermission(TENANT_IDS.clinic, 'doctor', 'role:read');
    signIn(USER_IDS.doctor, TENANT_IDS.clinic);
    await openMatrix();

    expect(rule()).not.toBeChecked();
  });

  it('has no accessibility violations', async () => {
    offer();
    const app = await openMatrix();

    await expectNoAxeViolations(app.container);
  });
});

// The role list says which roles require one (#1312).
describe('the authenticator in the role list', () => {
  const openList = async () => {
    const app = renderApp({ entry: '/roles' });
    await screen.findByRole('button', { name: 'Permissions: Doctor' });
    return app;
  };
  // The grid is a table or cards by its width; either way a row holds its actions and values.
  const rowOf = (name: string) => {
    const action = screen.getByRole('button', { name: `Permissions: ${name}` });
    return within(action.closest<HTMLElement>('tr, li')!);
  };
  const header = () => screen.queryByRole('columnheader', { name: 'Authenticator' });

  it('marks the roles that require one with a word and an icon', async () => {
    offer();
    setMockRoleMfa(TENANT_IDS.hospital, 'doctor', true);
    const { container } = await openList();

    expect(header()).toBeInTheDocument();
    const badge = rowOf('Doctor').getByText('Required');
    expect(badge.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(rowOf('Pharmacist').getByText('Not required')).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it('is left out where the hospital has no authenticator and no role requires one', async () => {
    await openList();

    expect(header()).toBeNull();
    expect(screen.queryByText('Not required')).toBeNull();
  });

  it('says a saved rule is off while the hospital has the authenticator off', async () => {
    setMockRoleMfa(TENANT_IDS.hospital, 'doctor', true);
    await openList();

    expect(rowOf('Doctor').getByText('Required, but turned off here')).toBeInTheDocument();
    expect(rowOf('Pharmacist').getByText('Not required')).toBeInTheDocument();
  });

  it('says every role requires one when the hospital requires it of all staff', async () => {
    offer();
    setTenantFeature(TENANT_IDS.hospital, 'mfa_required', true);
    // The signed-in admin must have one, or the app sends them to set it up.
    setMockMfa(USER_IDS.admin, true);
    await openList();

    expect(rowOf('Doctor').getByText('Required of all staff')).toBeInTheDocument();
    expect(screen.queryByText('Not required')).toBeNull();
  });

  it('shows only the rules of the active hospital', async () => {
    offer(TENANT_IDS.hospital);
    offer(TENANT_IDS.clinic);
    setMockRoleMfa(TENANT_IDS.hospital, 'doctor', true);
    grantPermission(TENANT_IDS.clinic, 'receptionist', 'role:read');
    signIn(USER_IDS.receptionist, TENANT_IDS.clinic);
    await openList();

    expect(rowOf('Doctor').getByText('Not required')).toBeInTheDocument();
    expect(screen.queryByText('Required')).toBeNull();
  });
});
