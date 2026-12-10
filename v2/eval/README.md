# Recognition evaluation and test samples

Owner: builder B. Spec: CONTRACT.md sections 7 and 11.

Purpose: measure the v2 face pipeline before trusting a threshold. `recognition.matchThreshold` and
`recognition.minMargin` in `spec/constants.json` (0.45 / 0.08) were carried over from v1, which tuned
them on unaligned crops. Choose them from data from your own door camera.

## Public sample images (parity tests and smoke test)

`samples.json` lists public-domain portraits from Wikimedia Commons: official photos of US federal
officials taken by government photographers (White House, Senate, House, State Department) in the
course of their duties, which makes them public domain (17 U.S.C. 105). Each entry has the Commons page,
the file URL, the author, the license tag and a SHA-256 pin.

```sh
cd v2
uv run --project face/python python scripts/fetch-samples.py
```

This downloads into `eval/samples/orig/` (gitignored), checks every SHA-256 (a mismatch is deleted and
the script fails), shrinks each image to fit 640x640, and writes
`eval/samples/gallery/<person>/<n>.png` (the first 3 images of people with more than 3) and
`eval/samples/probes/<person>/<n>.png` (the rest; people with fewer images are impostors only).
Wikimedia rate-limits downloads of originals; the script waits out `Retry-After` (sometimes 10 minutes).

Parity references (CONTRACT 7.9) are rebuilt from the samples with:

```sh
cd face/python
uv run fwg-face parity --prefix-parent --out ../../spec/fixtures/face/parity.json \
  ../../eval/samples/gallery/*/*.png ../../eval/samples/probes/*/*.png
```

This also writes the raw RGB inputs to `eval/samples/rgb/`, which `face/web/parity.test.ts` reads.

## Running the evaluation

```sh
cd v2/eval
uv run python -m fwg_eval --gallery samples/gallery --probes samples/probes [--json out/report.json]
```

- Gallery people are enrolled the same way as in production: quality gate, consistency gate (R-ENROLL-02),
  mean template.
- Each probe image is matched alone against every template, using the door rules for one frame
  (best >= threshold and best - second > minMargin).
- **FRR**: share of genuine probes (person enrolled) that are not accepted as themselves.
- **FAR**: share of all probes that are accepted as someone else (including impostors who are not enrolled).
- **pairFAR**: share of (probe, other person's template) pairs that score at or above the threshold.
- Also printed: genuine scores, best impostor scores, and genuine margins (best minus second).

The public samples are a smoke test only. They are a few studio portraits of famous people, years
apart. They show that the harness works; they do not show how accurate the door will be.

## Building a real evaluation set (owner)

1. **Consent first.** Ask staff volunteers (at least 20; 50 is better), explain what is captured and why,
   and get written consent that says the images are for testing only and will be deleted by a set date.
   Do not use roster templates or any photos v1 kept.
2. **Gallery.** For each volunteer, take 3 frames the way enrollment does: on the office webcam
   (dashboard Enroll screen) and/or at a kiosk. Save them as `gallery/<volunteer-code>/1.png ... 3.png`.
   Use codes, not names.
3. **Probes.** On a different day, record each volunteer walking up to the real door kiosk at the usual
   times: morning light, evening, with and without glasses, hats, masks if they are worn. Save 5-10 frames
   per person as `probes/<volunteer-code>/*.png`. Also add a few people who are **not** in the gallery
   (consenting visitors or staff left out on purpose), so FAR is measured on real strangers.
4. Store the set outside git, on an encrypted disk. Run the harness, keep only the printed report (it
   holds numbers, not faces), and delete the images by the date you promised.
5. Pick the threshold where FAR is 0 on strangers and FRR is still acceptable (a rejected worker can retry
   or use a supervisor punch; a wrong person clocked in is worse). Set it per kiosk from the dashboard
   (`matchThreshold`, `minMargin`, within `recognition.thresholdBounds` / `marginBounds`). Change the
   defaults in `spec/constants.json` only when every kiosk agrees.

Never commit worker faces, embeddings of workers, or reports that name workers.

## Timing on a Raspberry Pi

`uv run fwg-face bench IMAGE` (in `face/python`) prints the median detect / align / embed / analyze time
for one 640x480 frame. Run it on the kiosk hardware before choosing a frame rate.
