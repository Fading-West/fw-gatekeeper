// Factory settings singleton (R-TZ-01/02). Owner: builder A.
import { v } from "convex/values";
import type { FactorySettingsView } from "../domain/api";
import { C } from "../domain/constants";
import { isValidTimezone } from "../domain/time";
import { mutation, query } from "./_generated/server";
import { A, ALL, audit, fail, getSettings, memberActor, requireMember, requireText } from "./lib";

export const get = query({
  args: {},
  handler: async (ctx): Promise<FactorySettingsView> => {
    await requireMember(ctx, ALL);
    const s = await getSettings(ctx);
    const anyPunch = await ctx.db.query("punches").first();
    return { factoryName: s.factoryName, timezone: s.timezone, timezoneEditable: anyPunch === null, modelVersion: C.face.modelVersion };
  },
});

export const update = mutation({
  args: { factoryName: v.optional(v.string()), timezone: v.optional(v.string()) },
  handler: async (ctx, a): Promise<null> => {
    const actor = await requireMember(ctx, A);
    const s = await getSettings(ctx);
    const next = { factoryName: a.factoryName === undefined ? s.factoryName : requireText(a.factoryName, "Factory name"), timezone: s.timezone };
    if (a.timezone !== undefined && a.timezone !== s.timezone) {
      if (!isValidTimezone(a.timezone)) fail("INVALID_ARGUMENT", "Choose a valid time zone.");
      if (await ctx.db.query("punches").first()) fail("TIMEZONE_LOCKED", "The time zone cannot change after the first punch.");
      next.timezone = a.timezone;
    }
    if (s.doc) await ctx.db.patch(s.doc._id, next);
    else await ctx.db.insert("settings", { key: "factory", ...next });
    await audit(ctx, { actor: memberActor(actor), action: "settings.update", targetTable: "settings", targetId: "factory", details: { before: { factoryName: s.factoryName, timezone: s.timezone }, after: next } });
    return null;
  },
});
