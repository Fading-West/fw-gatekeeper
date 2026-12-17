/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as access from "../access.js";
import type * as activity from "../activity.js";
import type * as alerts from "../alerts.js";
import type * as auth from "../auth.js";
import type * as bench from "../bench.js";
import type * as closeouts from "../closeouts.js";
import type * as corrections from "../corrections.js";
import type * as crons from "../crons.js";
import type * as devtools from "../devtools.js";
import type * as engine from "../engine.js";
import type * as exceptions from "../exceptions.js";
import type * as http from "../http.js";
import type * as importV1 from "../importV1.js";
import type * as jobs from "../jobs.js";
import type * as kioskApi from "../kioskApi.js";
import type * as kioskEnrollments from "../kioskEnrollments.js";
import type * as kiosks from "../kiosks.js";
import type * as lib from "../lib.js";
import type * as maintenance from "../maintenance.js";
import type * as members from "../members.js";
import type * as pinSealing from "../pinSealing.js";
import type * as records from "../records.js";
import type * as retention from "../retention.js";
import type * as schedules from "../schedules.js";
import type * as settings from "../settings.js";
import type * as shiftBoardImport from "../shiftBoardImport.js";
import type * as today from "../today.js";
import type * as workers from "../workers.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  access: typeof access;
  activity: typeof activity;
  alerts: typeof alerts;
  auth: typeof auth;
  bench: typeof bench;
  closeouts: typeof closeouts;
  corrections: typeof corrections;
  crons: typeof crons;
  devtools: typeof devtools;
  engine: typeof engine;
  exceptions: typeof exceptions;
  http: typeof http;
  importV1: typeof importV1;
  jobs: typeof jobs;
  kioskApi: typeof kioskApi;
  kioskEnrollments: typeof kioskEnrollments;
  kiosks: typeof kiosks;
  lib: typeof lib;
  maintenance: typeof maintenance;
  members: typeof members;
  pinSealing: typeof pinSealing;
  records: typeof records;
  retention: typeof retention;
  schedules: typeof schedules;
  settings: typeof settings;
  shiftBoardImport: typeof shiftBoardImport;
  today: typeof today;
  workers: typeof workers;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
