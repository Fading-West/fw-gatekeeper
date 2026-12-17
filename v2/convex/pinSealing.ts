// Manual-punch PIN sealing key (CONTRACT 6.3/6.4). The private key lives only in the Convex env var
// C.pin.sealing.envVar (docs/CUTOVER.md); kiosks get the public half in /supervisors. Owner: builder A.
import type { PinSealingStatus } from "../domain/api";
import { C } from "../domain/constants";
import { parseSealingKey, type SealingKey } from "../domain/sealing";
import { query } from "./_generated/server";
import { ALL, requireMember } from "./lib";

/** Read on every use, so setting or rotating the env var takes effect without a deploy. */
export const sealingKey = (): SealingKey => parseSealingKey(process.env[C.pin.sealing.envVar]);

/** Dashboard warning: without the key, manual punches fail closed (kiosks refuse them, the server rejects them). */
export const status = query({
  args: {},
  handler: async (ctx): Promise<PinSealingStatus> => {
    await requireMember(ctx, ALL);
    const k = sealingKey();
    return k.ok ? { configured: true, problem: null } : { configured: false, problem: k.problem };
  },
});
