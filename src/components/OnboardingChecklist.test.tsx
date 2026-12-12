import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import OnboardingChecklist from './OnboardingChecklist';

vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => children }));

let saved: string | null;
let trees: ReactTestRenderer[];
const storage = {
  getItem: () => saved,
  setItem: vi.fn((_key: string, value: string) => { saved = value; }),
};

beforeEach(() => {
  saved = null;
  trees = [];
  storage.setItem.mockClear();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', { localStorage: storage });
});

afterEach(async () => {
  await act(async () => { trees.forEach(tree => tree.unmount()); });
  vi.unstubAllGlobals();
});

async function openChecklist() {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(<OnboardingChecklist role="viewer" />); });
  trees.push(tree);
  return tree;
}

async function complete(tree: ReactTestRenderer, task: string) {
  await act(async () => tree.root.findByProps({ 'aria-label': 'Mark complete: ' + task }).props.onClick());
}

it('preserves both tabs’ completed tasks when a checklist was opened before another tab saved', async () => {
  const firstTab = await openChecklist();
  const secondTab = await openChecklist();

  await complete(firstTab, 'Read the dashboard');
  await complete(secondTab, 'Review a shift briefing');

  const freshTab = await openChecklist();
  for (const task of ['Read the dashboard', 'Review a shift briefing']) {
    expect(freshTab.root.findByProps({ 'aria-label': 'Mark incomplete: ' + task }).props['aria-pressed']).toBe(true);
  }
});

it('keeps multiple completed tasks in this tab when storage can be read but cannot be written', async () => {
  storage.setItem.mockImplementationOnce(() => { throw new Error('Storage quota exceeded'); });
  const tab = await openChecklist();

  await complete(tab, 'Read the dashboard');
  await complete(tab, 'Review a shift briefing');

  const freshTab = await openChecklist();
  for (const task of ['Read the dashboard', 'Review a shift briefing']) {
    expect(freshTab.root.findByProps({ 'aria-label': 'Mark incomplete: ' + task }).props['aria-pressed']).toBe(true);
  }
});

it('merges a previously failed local write with newer progress from another tab', async () => {
  const firstTab = await openChecklist();
  const secondTab = await openChecklist();
  storage.setItem.mockImplementationOnce(() => { throw new Error('Storage quota exceeded'); });

  await complete(firstTab, 'Read the dashboard');
  await complete(secondTab, 'Review a shift briefing');
  await complete(firstTab, 'Inspect the activity log');

  const freshTab = await openChecklist();
  for (const task of ['Read the dashboard', 'Review a shift briefing', 'Inspect the activity log']) {
    expect(freshTab.root.findByProps({ 'aria-label': 'Mark incomplete: ' + task }).props['aria-pressed']).toBe(true);
  }
});
