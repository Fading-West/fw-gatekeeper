import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { getFunctionName } from 'convex/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type Member = { id: string; userId: string; email: string; role: 'admin' | 'enrollment' | 'viewer'; active: boolean; createdAt: string };

const state = vi.hoisted(() => ({
  members: [] as Member[],
  reset: vi.fn(),
}));

vi.mock('@/components/Toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('convex/react', () => ({
  useQuery: (ref: unknown) => getFunctionName(ref as never) === 'portalMembers:current'
    ? { role: 'admin', email: 'admin@example.test' }
    : state.members,
  useAction: (ref: unknown) => getFunctionName(ref as never) === 'portalMembers:resetPortalAccountPassword' ? state.reset : vi.fn(),
  useMutation: () => vi.fn(),
}));

import AccountsPage from './page';

let tree: ReactTestRenderer | undefined;
const label = (node: any): string => typeof node === 'string' ? node : (node?.children || []).map(label).join('');
const text = () => label(tree!.toJSON());
const button = (name: string) => tree!.root.findAllByType('button').find((node) => label(node) === name);

const member = (active: boolean): Member => ({ id: 'member-1', userId: 'user-1', email: 'pat@example.test', role: 'viewer', active, createdAt: '2026-11-01T00:00:00.000Z' });

async function resetPassword() {
  await act(async () => { tree = create(<AccountsPage />); });
  await act(async () => tree!.root.findByProps({ type: 'email' }).props.onChange({ target: { value: 'pat@example.test' } }));
  await act(async () => button('Reset Password')!.props.onClick());
}

beforeEach(() => {
  vi.stubGlobal('window', { confirm: vi.fn(() => true) });
  state.reset.mockImplementation(async ({ email, role }: { email: string; role: string }) => ({
    email, role, active: state.members.find((m) => m.email === email)?.active ?? true,
  }));
});

afterEach(async () => {
  if (tree) await act(async () => tree!.unmount());
  tree = undefined;
  vi.unstubAllGlobals();
});

it('does not present a disabled account as ready after its password reset', async () => {
  state.members = [member(false)];
  await resetPassword();
  expect(state.reset).toHaveBeenCalledWith(expect.objectContaining({ email: 'pat@example.test', role: 'viewer' }));
  // Sign-in is refused for inactive members, so these credentials cannot work yet.
  expect(text()).not.toContain('Account ready');
  expect(text()).toContain('Password reset · account disabled');
  expect(text()).toContain('Reactivate this account under Portal users before sharing these credentials');
  expect(button('Copy Credentials')).toBeUndefined();

  // Reactivating from the member list makes the same credentials usable.
  state.members = [member(true)];
  await act(async () => tree!.update(<AccountsPage />));
  expect(text()).toContain('Account ready');
  expect(text()).not.toContain('account disabled');
  expect(button('Copy Credentials')).toBeDefined();
});

it('still presents an active account reset as ready to share', async () => {
  state.members = [member(true)];
  await resetPassword();
  expect(text()).toContain('Account ready');
  expect(text()).toContain('Temporary password:');
  expect(button('Copy Credentials')).toBeDefined();
});
