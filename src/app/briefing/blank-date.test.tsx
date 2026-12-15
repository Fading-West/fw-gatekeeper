import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import BriefingPage from './page';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('date=2026-09-14') }));
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/hooks/usePortalRole', () => ({ usePortalRole: () => 'viewer' }));
vi.mock('@/components/Toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
const label = (node: any): string => typeof node === 'string' ? node : (node?.children || []).map(label).join('');
let tree: ReactTestRenderer;
let fetchMock: ReturnType<typeof vi.fn>;
const dateInput = () => tree.root.findAllByType('input').find((node) => node.props.type === 'date')!;

beforeEach(async () => {
  // Like the real route, an empty ?date= resolves to factory today.
  fetchMock = vi.fn(async (url: string) => {
    const requested = new URL(url, 'http://localhost').searchParams.get('date') || '2026-10-20';
    return { ok: true, json: async () => ({ date: requested, summary: {}, departments: [], workers: [], action_items: [],
      schedules: {}, kiosks: { total: 0, counts: {}, rows: [] } }) };
  });
  vi.stubGlobal('fetch', fetchMock);
  await act(async () => { tree = create(<BriefingPage />); });
});
afterEach(async () => { await act(async () => tree.unmount()); vi.unstubAllGlobals(); });

it('asks for a date instead of requesting factory today when the date field is cleared', async () => {
  fetchMock.mockClear();
  await act(async () => dateInput().props.onChange({ target: { value: '' } }));

  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([]);
  expect(label(tree.toJSON())).toContain('Choose a date to view the shift briefing.');
  expect(label(tree.toJSON())).not.toContain('different shift date');

  await act(async () => dateInput().props.onChange({ target: { value: '2026-09-15' } }));
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/shift-briefing?date=2026-09-15']);
  expect(label(tree.toJSON())).not.toContain('Choose a date to view the shift briefing.');
});
