// SCAFFOLD STUB. Owner: builder A. Kiosk HTTP API (CONTRACT.md section 6) is mounted here under /kiosk/v1/*.
import { httpRouter } from "convex/server";
import { auth } from "./auth";

const http = httpRouter();
auth.addHttpRoutes(http);

export default http;
