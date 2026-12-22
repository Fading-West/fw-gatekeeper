import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { getFunctionName } from 'convex/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type Member = { id: string; userId: string; email: string; role: 'admin' | 'enrollment' | 'viewer'; active: boolean; createdAt: string; updatedAt?: string };

const state = vi.hoisted(() => ({
  members: [] as Member[],
  reset: vi.fn(),
  setActive: vi.fn(),
}));

vi.mock('@/components/Toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('convex/react', () => ({
  useQuery: (ref: unknown) => getFunctionName(ref as never) === 'portalMembers:current'
    ? { role: 'admin', email: 'admin@example.test' }
    : state.members,
  useAction: (ref: unknown) => getFunctionName(ref as never) === 'portalMembers:resetPortalAccountPassword' ? state.reset : vi.fn(),
  useMutation: (ref: unknown) => getFunctionName(ref as never) === 'portalMembers:setActive' ? state.setActive : vi.fn(),
}));

import AccountsPage from './page';

let tree: ReactTestRenderer | undefined;
const label = (node: any): string => typeof node === 'string' ? node : (node?.children || []).map(label).join('');
const text = () => label(tree!.toJSON());
const button = (name: string) => tree!.root.findAllByType('button').find((node) => label(node) === name);

const member = (active: boolean, updatedAt = '2026-11-30T10:00:00.000Z'): Member => ({
  id: 'member-1', userId: 'user-1', email: 'pat@example.test', role: 'viewer', active, createdAt: '2026-11-01T00:00:00.000Z', updatedAt,
});
const showList = async (members: Member[]) => {
  state.members = members;
  await act(async () => tree!.update(<AccountsPage />));
};
const expectDisabled = () => {
  expect(text()).not.toContain('Account ready');
  expect(text()).toContain('Password reset · account disabled');
  expect(text()).toContain('Reactivate this account under Portal users before sharing these credentials');
  expect(button('Copy Credentials')).toBeUndefined();
};
const expectReady = () => {
  expect(text()).toContain('Account ready');
  expect(text()).not.toContain('account disabled');
  expect(button('Copy Credentials')).toBeDefined();
};

async function resetPassword(serverActive: boolean) {
  state.reset.mockImplementation(async ({ email, role }: { email: string; role: string }) => ({ email, role, active: serverActive }));
  await act(async () => { tree = create(<AccountsPage />); });
  await act(async () => tree!.root.findByProps({ type: 'email' }).props.onChange({ target: { value: 'pat@example.test' } }));
  await act(async () => button('Reset Password')!.props.onClick());
  expect(state.reset).toHaveBeenCalledWith(expect.objectContaining({ email: 'pat@example.test', role: 'viewer' }));
}

beforeEach(() => {
  vi.stubGlobal('window', { confirm: vi.fn(() => true) });
  state.setActive.mockReset();
  state.setActive.mockResolvedValue(null);
});

const reactivateHere = async () => {
  await act(async () => button('Reactivate')!.props.onClick());
  expect(state.setActive).toHaveBeenCalledWith({ userId: 'user-1', active: true });
};

afterEach(async () => {
  if (tree) await act(async () => tree!.unmount());
  tree = undefined;
  vi.unstubAllGlobals();
});

it('does not present a disabled account as ready after its password reset', async () => {
  state.members = [member(false)];
  await resetPassword(false);
  // Sign-in is refused for inactive members, so these credentials cannot work yet.
  expectDisabled();
  // The reset's own write arrives; still disabled.
  await showList([member(false, '2026-11-30T10:05:00.000Z')]);
  expectDisabled();
  // Reactivate on this page commits after the reset: the same credentials work.
  await reactivateHere();
  await showList([member(true, '2026-11-30T10:06:00.000Z')]);
  expectReady();
});

it('stays disabled until the member list also shows this page\'s reactivation', async () => {
  state.members = [member(false)];
  await resetPassword(false);
  await reactivateHere();
  // The list has not caught up with the reactivation yet.
  expectDisabled();
  await showList([member(true, '2026-11-30T10:06:00.000Z')]);
  expectReady();
});

it('keeps a disabled result when this page\'s reactivation fails', async () => {
  state.members = [member(false)];
  await resetPassword(false);
  state.setActive.mockRejectedValue(new Error('Insufficient permissions'));
  await act(async () => button('Reactivate')!.props.onClick());
  expectDisabled();
});

it('never treats an active row seen after a disabled result as a reactivation', async () => {
  // Disabled when the page loaded; another admin reactivates and a third
  // disables again while the reset is pending. The reset reports disabled
  // before the list receives that last disable.
  state.members = [member(false)];
  await resetPassword(false);
  await showList([member(true, '2026-11-30T10:06:00.000Z')]);
  expectDisabled();
  await showList([member(false, '2026-11-30T10:07:00.000Z')]);
  expectDisabled();
});

it('keeps a disabled reset result over a member list that has not caught up', async () => {
  // Another admin disabled the member after this page loaded its list.
  state.members = [member(true)];
  await resetPassword(false);
  expectDisabled();
  // The same stale row re-rendered is not a reactivation.
  await showList([member(true)]);
  expectDisabled();
  await showList([member(false, '2026-11-30T10:05:00.000Z')]);
  expectDisabled();
});

it('withdraws ready credentials when the member list later shows the account disabled', async () => {
  state.members = [member(true)];
  await resetPassword(true);
  expectReady();
  await showList([member(false, '2026-11-30T10:07:00.000Z')]);
  expectDisabled();
});

it('still presents an active account reset as ready to share', async () => {
  state.members = [member(true)];
  await resetPassword(true);
  expectReady();
  expect(text()).toContain('Temporary password:');
});

it('runs a reset and a member update one at a time so their answers cannot cross', async () => {
  state.members = [member(false)];
  let finishReset: (value: unknown) => void = () => {};
  state.reset.mockImplementation(() => new Promise((resolve) => { finishReset = resolve; }));
  await act(async () => { tree = create(<AccountsPage />); });
  await act(async () => tree!.root.findByProps({ type: 'email' }).props.onChange({ target: { value: 'pat@example.test' } }));
  await act(async () => { void button('Reset Password')!.props.onClick(); });
  // While the reset is pending, Reactivate is unavailable and inert.
  expect(button('Reactivate')!.props.disabled).toBe(true);
  await act(async () => button('Reactivate')!.props.onClick());
  expect(state.setActive).not.toHaveBeenCalled();
  await act(async () => finishReset({ email: 'pat@example.test', role: 'viewer', active: false }));
  expectDisabled();

  // While a reactivation is pending, a new reset cannot start.
  let finishReactivate: (value: unknown) => void = () => {};
  state.setActive.mockImplementation(() => new Promise((resolve) => { finishReactivate = resolve; }));
  await act(async () => { void button('Reactivate')!.props.onClick(); });
  await act(async () => tree!.root.findByProps({ type: 'email' }).props.onChange({ target: { value: 'pat@example.test' } }));
  expect(button('Reset Password')!.props.disabled).toBe(true);
  await act(async () => button('Reset Password')!.props.onClick());
  expect(state.reset).toHaveBeenCalledTimes(1);
  await act(async () => finishReactivate(null));
  await showList([member(true, '2026-11-30T10:06:00.000Z')]);
  expectReady();
});
