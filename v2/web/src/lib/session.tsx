// Signed-in member + factory settings, shared by every area.
import { createContext, useContext, useEffect, useState } from "react";
import type { FactorySettingsView, MeView } from "../../../domain";
import { factoryDateOf } from "./time";

export interface Session {
  me: MeView;
  settings: FactorySettingsView;
  tz: string;
  canEdit: boolean;
  isAdmin: boolean;
}

export const SessionContext = createContext<Session | null>(null);

export function useSession(): Session {
  const s = useContext(SessionContext);
  if (!s) throw new Error("useSession outside SessionContext");
  return s;
}

export function makeSession(me: MeView, settings: FactorySettingsView): Session {
  return {
    me,
    settings,
    tz: settings.timezone,
    canEdit: me.role === "admin" || me.role === "supervisor",
    isAdmin: me.role === "admin",
  };
}

/** Browser clock, ticking each minute. Only for display and for picking "today" (never sent as `now`). */
export function useNow(stepMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), stepMs);
    return () => clearInterval(id);
  }, [stepMs]);
  return now;
}

/** Today's factory date; rolls over at factory midnight. */
export function useToday(): string {
  const { tz } = useSession();
  return factoryDateOf(useNow(), tz);
}
