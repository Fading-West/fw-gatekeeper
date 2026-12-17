# Gatekeeper V2 dashboard enrollment release

Updated December 16, 2026 (America/Chicago). Staging is live on the dashboard-only candidate. Production remains on its original build. The staging steps below are recorded for reproducibility. Production requires separate authorization. No attendance switch, kiosk installation, account change, model upload or Convex deployment is part of this release. Keep V1 authoritative.

## Staging release record

- Render marked `dep-dchie0hksfps7398dekg` live at 18:04:40 CST on December 16. Only `v2/enrollment-ui-dec17` was published at `59f64c8af487e2a506dab251837d1970d858ccd9`. The staging URL, staging backend, rewrite and disabled auto-deploy setting were preserved.
- All 18 served assets matched SHA-256 values from a clean build. Eight dashboard paths returned HTTP 200. A fresh nested worker link required sign-in and showed the staging warning.
- Both upstream models and the WASM runtime returned HTTP 200. A zero buffer and three advancing blank canvas video frames each produced `no_face` without a detection or embedding. The simulated stream stopped. There were no local model requests.
- All 32 focused tests passed on the published revision. The isolated UI harness passed consent, guidance and simulated completion at 375 and 1280 pixels with fake video, mock inference and mock records. The deployed browser check stayed signed out. No account changes, saved enrollments, real faces or physical cameras were involved.
- Rollback was unnecessary. The previous live staging deploy was `dep-dchhv3dg1s2s73epau1g`. Before release, all 18 of its assets matched a clean rebuild of `33fa7e807f46794327255548743812b3599b12fb`. Render's read API did not report artifact eligibility. The verified rebuild below is the fallback if the retained artifact is unavailable.

## Pre-release checks

- Signed out on staging, the deployed browser engine fetched both pinned upstream binaries and loaded the local WASM runtime. A 640 × 480 zero-filled RGB buffer produced `no_face` with null detection and embedding. No camera, account or record was used. The worker route returned HTTP 200.
- Production uses the older loader. Its two requests under `/models/` return HTTP 404 with HTML. The new upstream mode deliberately leaves those URLs empty and fetches the pinned URLs in `v2/spec/constants.json` instead. Both model hashes must verify before camera permission. The download requires access to huggingface.co and its redirect CDN.
- The local candidate passed typecheck, lint, 319 tests in an isolated checkout without models, and a fake-camera UI run at 375 and 1280 pixels. Nineteen tests requiring models or parity samples skipped. Both hosted target builds passed. A deliberately mismatched target failed before building. The physical camera check remains outstanding.

## Release procedure

1. Review the dashboard-only revision from the repository root. It contains the staging dashboard changes and the new enrollment fixes. It excludes the Pi installation work. Build from this revision, not the current door branch. Do not push to master because V1 auto-deploys from there.

   ```bash
   sha=59f64c8af487e2a506dab251837d1970d858ccd9
   branch=v2/enrollment-ui-dec17
   test "$(git rev-parse "$branch")" = "$sha" &&
     git diff --check 647266b "$sha" &&
     git diff --stat 647266b "$sha"
   ```

2. Once release publication is authorized, push only this named branch.

   ```bash
   git push origin "$sha:refs/heads/$branch"
   git ls-remote origin "refs/heads/$branch"
   ```

3. In Render confirm Noah Thies's Workspace (`tea-cspurkjtq21c73bouiug`). Check the current live deploy against the table and verify the Rollback option is available. If the live revision differs, capture the new baseline and review intervening changes first. Both static sites use repository root, publish directory `v2/dist`, auto-deploy off and the existing rewrite `/people/*` → `/index.html`. Leave that rewrite in place. Preserve each site's own VITE_CONVEX_URL. The build rejects a missing or mismatched URL.

   | Target | Service ID | Original branch | Live deploy before this release | Public client URL |
   | --- | --- | --- | --- | --- |
   | fw-gatekeeper-v2-staging | srv-dcfmmld6e07s73dar21g | v2/door-launch-dec17 | dep-dchhv3dg1s2s73epau1g | https://deafening-marlin-724.convex.cloud |
   | fw-gatekeeper-v2 | srv-dcfn9cbl550s739oi67g | master | dep-dcfn9cjl550s739oi75g | https://formal-goldfinch-568.convex.cloud |

4. Stage first. In the Render service settings select branch `v2/enrollment-ui-dec17`, keep automatic deploys off and set the build command below. Save. In Deploys choose **Manual Deploy → Deploy a specific commit** and select the full candidate SHA above. If the save already started the correct build, follow it instead of starting another. Require status **Live** on that SHA.

   ```sh
   cd v2 && npm ci --include=dev && bash scripts/build-hosted-dashboard.sh staging
   ```

5. Use the checks below on [staging](https://fw-gatekeeper-v2-staging.onrender.com). After hardware validation and production approval, repeat step 4 on **fw-gatekeeper-v2** with the same SHA and the production command. Recheck [production](https://fw-gatekeeper-v2.onrender.com) using only signed-out checks and a blank buffer. Keep production attendance disabled.

   ```sh
   cd v2 && npm ci --include=dev && bash scripts/build-hosted-dashboard.sh production
   ```

## Acceptance checks

- Confirm the page title, staging warning only on staging, correct Convex host, and HTTP 200 for a fresh load of /login, /people and /people/route-check?enroll=1 while signed out. The last link must require sign-in. No camera prompt should appear.
- In a fresh signed-out browser on the target site, this optional developer-console smoke test reads the site's own public JS chunks and calls the engine with zero pixels. It makes no enrollment mutation and never opens a camera. Expect `no_face`, no embedding and no local ONNX requests. Verify both upstream downloads and the WASM asset in Network. A new bundler naming convention may require inspecting the chunk names manually.

   ```js
   const modulePath = async (url, name) => {
     const source = await (await fetch(url)).text();
     const file = source.match(new RegExp(name + "-[A-Za-z0-9_-]+[.]js"))?.[0];
     if (!file) throw Error("Missing chunk " + name);
     return "/assets/" + file;
   };
   let path = document.querySelector('script[type="module"]').src;
   for (const name of ["Worker", "Enroll", "web"]) path = await modulePath(path, name);
   const engine = await (await import(path)).loadFaceEngine();
   try {
     const result = await engine.analyze({ width: 640, height: 480, data: new Uint8Array(640 * 480 * 3) });
     console.log(engine.modelVersion, result.issue, result.detection === null, result.embedding === null);
   } finally {
     await engine.dispose();
   }
   ```

- On approved staging hardware only, point the camera at a blank wall with no people in view. Use an existing authorized tester and fictional worker. Verify consent is required, both models finish before camera permission, denial gives a retry, allowing access shows a live preview, and an empty scene stays at zero frames. Check portrait and landscape framing and overlay alignment with a synthetic fixture only if approved.
- Cancel, navigate away, unplug the camera, deny access, reconnect and retry. Check the camera indicator goes off after cancel, error and completion. A stalled stream should offer retry after 15 seconds. Verify no template is written in a blank test. A successful three-frame save requires a separately authorized synthetic staging test.
- Door acceptance is separate. Camera placement, lighting, recognition latency, USB recovery, reboot, offline queue recovery, worker consent and accuracy remain outside this dashboard check. No evidence of physical presence or spoof resistance follows from a still-image test.

## Rollback

For a wrong backend, broken sign-in or route, model failure, unwanted camera activity or capture regression, stop promotion. In the affected service's Deploys page select the original successful deploy ID in the table, then **Rollback → Rollback to this deploy**. Verify **Live**, sign-in, the nested route, the client URL and auto-deploy off. [Render rollback](https://render.com/docs/rollbacks) reuses a retained artifact but leaves current service settings in place. Restore the original branch and build command for future builds. If the artifact is unavailable, restore those settings first, then manually deploy the exact original SHA. Avoid a redundant build if the correct one already started.

Staging baseline `33fa7e807f46794327255548743812b3599b12fb`

```sh
set -e; cd v2; npm ci --include=dev; FWG_ENABLE_FACE_MODELS=upstream npm run build; test ! -d dist/models; sed -i 's|<title>FW Gatekeeper</title>|<meta name="robots" content="noindex,nofollow"><title>STAGING · FW Gatekeeper</title>|' dist/index.html; for page in login review people kiosks records settings 404; do cp dist/index.html "dist/$page.html"; done
```

Production baseline `647266bec503abce5507b4ce6b18a74a624a07bc`

```sh
set -e; cd v2; npm ci --include=dev; npm run build; test ! -d dist/models; sed -i 's|<title>FW Gatekeeper</title>|<meta name="robots" content="noindex,nofollow"><title>FW Gatekeeper V2</title>|' dist/index.html; for page in login review people kiosks records settings 404; do cp dist/index.html "dist/$page.html"; done
```

**Production rollback restores the known enrollment 404.** Suspend enrollment on that revision. Static-site rollback cannot reverse records or credential changes. No data rollback is needed for this UI-only change.
