// TEST HARNESS ONLY (aliased for "convex/react" in `vite --mode harness`; never in production).
// Answers useQuery/useMutation/useAction from typed fixtures; ?signedout=1 shows sign-in.
import { type FunctionReference, getFunctionName } from "convex/server";
import { FIXTURES, MUTATIONS } from "./fixtures";
import { harnessParam } from "./params";

export class ConvexReactClient {
  constructor(_url?: string) {}
}

const cache = new Map<string, unknown>();

export function useQuery(ref: FunctionReference<"query">, args?: Record<string, unknown> | "skip"): unknown {
  if (args === "skip") return undefined;
  return answer(ref, args);
}

/** Same answers as useQuery; a failing fixture comes back as an Error value, as in convex/react. */
export function useQueries(queries: Record<string, { query: FunctionReference<"query">; args: Record<string, unknown> }>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, q] of Object.entries(queries)) {
    try {
      out[k] = answer(q.query, q.args);
    } catch (e) {
      out[k] = e;
    }
  }
  return out;
}

function answer(ref: FunctionReference<"query">, args?: Record<string, unknown>): unknown {
  const name = getFunctionName(ref);
  if (harnessParam("loading") === name) return undefined;
  if (harnessParam("fail") === name) throw new Error("network connection lost");
  const key = `${name}:${JSON.stringify(args ?? {})}`;
  if (!cache.has(key)) {
    const fx = FIXTURES[name];
    if (!fx) throw new Error(`harness: no fixture for ${name}`);
    cache.set(key, fx(args ?? {}));
  }
  return cache.get(key);
}

// Imperative readiness checks must stay on the same local fixtures as subscriptions.
export function useConvex() {
  return {
    async query(ref: FunctionReference<"query">, args: Record<string, unknown>) {
      const name = getFunctionName(ref);
      const fx = FIXTURES[name];
      if (!fx || harnessParam("fail") === name) throw new Error("harness: unavailable query " + name);
      return fx(args);
    },
  };
}

function call(kind: string) {
  return (ref: FunctionReference<"mutation" | "action">) => {
    const name = getFunctionName(ref);
    return async (args: Record<string, unknown>) => {
      console.info(`[harness] ${kind} ${name}`, args);
      return MUTATIONS[name]?.(args) ?? null;
    };
  };
}

export const useMutation = call("mutation");
export const useAction = call("action");

export function useConvexAuth() {
  return { isLoading: false, isAuthenticated: harnessParam("signedout") !== "1" };
}
