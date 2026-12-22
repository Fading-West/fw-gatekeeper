import type { ComponentProps } from 'react';

export const usePathname = () => '/missing';
export const useRouter = () => ({ push() {}, refresh() {} });
export const useAuthActions = () => ({ signOut: async () => {} });
export const useQuery = () => ({ role: 'admin' });
export default function Link(props: ComponentProps<'a'>) {
  return <a {...props} />;
}
