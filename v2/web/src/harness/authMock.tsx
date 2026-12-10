// TEST HARNESS ONLY (aliased for "@convex-dev/auth/react" in `vite --mode harness`).
import type { ReactNode } from "react";

export function ConvexAuthProvider({ children }: { children: ReactNode; client?: unknown }) {
  return <>{children}</>;
}

export function useAuthActions() {
  return {
    signIn: async () => {
      throw new Error("InvalidSecret");
    },
    signOut: async () => undefined,
  };
}
