import { act, create } from 'react-test-renderer';
import { beforeEach, expect, it, vi } from 'vitest';
import LoginPage from './page';

const { signIn, push, refresh } = vi.hoisted(() => ({ signIn: vi.fn(), push: vi.fn(), refresh: vi.fn() }));
vi.mock('@convex-dev/auth/react', () => ({ useAuthActions: () => ({ signIn }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, refresh }) }));
beforeEach(() => { vi.clearAllMocks(); signIn.mockResolvedValue({ signingIn: true }); });

it('allows signing in with a valid password whose length includes surrounding spaces', async () => {
  let tree!: ReturnType<typeof create>;
  await act(async () => { tree = create(<LoginPage />); });
  try {
    await act(async () => {
      const inputs = tree.root.findAllByType('input');
      inputs[0].props.onChange({ target: { value: 'member@example.com' } });
      inputs[1].props.onChange({ target: { value: '  Ab1   ' } });
    });
    expect(tree.root.findByProps({ type: 'submit' }).props.disabled).toBe(false);
    await act(async () => tree.root.findByType('form').props.onSubmit({ preventDefault() {} }));
    expect(signIn).toHaveBeenCalledWith('password', { flow: 'signIn', email: 'member@example.com', password: '  Ab1   ' });
  } finally { await act(async () => tree.unmount()); }
});

it('associates both sign-in inputs with their persistent visible labels', async () => {
  let tree!: ReturnType<typeof create>;
  await act(async () => { tree = create(<LoginPage />); });
  try {
    const labels = tree.root.findAllByType('label');
    const inputs = tree.root.findAllByType('input');
    expect(labels.map(label => label.children.join(''))).toEqual(['Email', 'Password']);
    expect(inputs.every(input => typeof input.props.id === 'string' && input.props.id.length > 0)).toBe(true);
    expect(new Set(inputs.map(input => input.props.id)).size).toBe(2);
    expect(labels.map(label => label.props.htmlFor)).toEqual(inputs.map(input => input.props.id));
  } finally { await act(async () => tree.unmount()); }
});
