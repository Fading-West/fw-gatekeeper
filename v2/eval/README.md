# Recognition evaluation harness (placeholder)

Owner: builder B. Spec: CONTRACT.md sections 7 and 11.

Purpose: measure the v2 face pipeline before trusting a threshold. Output: false-accept and
false-reject rates at thresholds 0.30-0.70 (step 0.05), plus best/second-best margin statistics,
so `recognition.matchThreshold` and `recognition.minMargin` in `spec/constants.json` are chosen
from data rather than carried over blindly from v1 (0.45 / 0.08, tuned on unaligned crops).

Planned layout:

- `samples.json` - public-domain/CC0 face images used for parity tests: URL, SHA-256, license.
- `samples/` (gitignored) - downloaded samples.
- `fwg_eval/` - `uv run python -m fwg_eval --gallery DIR --probes DIR`.
  `gallery/<person>/*.png` enroll (3 frames, same gate as production);
  `probes/<person>/*.png` are matched against every gallery template.

Building a real evaluation set: only with written consent from staff volunteers, captured on a
kiosk-class camera at the door and on the office webcam, stored outside git, deleted after use.
Never commit worker faces.
