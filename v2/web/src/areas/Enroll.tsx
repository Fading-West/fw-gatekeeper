// Browser enrollment (R-ENROLL-*, R-BIO-01): consent -> models -> camera -> 3 good frames -> save template.
// Lazy chunk: face/web and onnxruntime-web load only when this screen opens (CONTRACT §7.8).
import { useMutation } from "convex/react";
import { useEffect, useRef, useState } from "react";
import { C, type WorkerDetail } from "../../../domain";
import type { FaceEngine, QualityIssue } from "../../../face/web";
import { api } from "../convex";
import { apiError, errorText } from "../lib/errors";
import { Button, Checkbox, Notice } from "../ui";

type Phase =
  | { kind: "consent" }
  | { kind: "loading" }
  | { kind: "permission" }
  | { kind: "capturing" }
  | { kind: "saving" }
  | { kind: "error"; message: string; retry: "camera" | "capture" | "consent" };

const HINT: Record<QualityIssue, string> = {
  no_face: "Face the camera",
  multiple_faces: "Only one person in view",
  face_too_small: "Move closer",
};

export function cameraErrorText(e: unknown): string {
  const name = e instanceof DOMException || e instanceof Error ? e.name : "";
  if (name === "NotAllowedError" || name === "SecurityError")
    return "The browser blocked the camera. Allow camera access for this site (the camera icon in the address bar), then try again.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No camera was found. Connect one, or use a phone or laptop with a camera.";
  if (name === "NotReadableError") return "Another app is using the camera. Close it and try again.";
  return "The camera didn't start. Try again.";
}

export function modelErrorText(e: unknown): string {
  if (e instanceof Error && e.name === "TimeoutError")
    return "The face model download timed out. Check your network and try again.";
  if (e instanceof Error && e.message.endsWith(": HTTP 404"))
    return "A face model is missing. Ask an admin to check the model source for this dashboard.";
  return e instanceof Error && e.message.includes("MODEL_DIGEST_MISMATCH")
    ? "The face models didn't download correctly. Reload the page and try again."
    : "The face models didn't load. Check the connection and try again.";
}

const { captureFrames, captureSpacingMs, consentMaxAgeMs } = C.enrollment;

export default function Enroll({ worker, onClose, onDone = onClose, onNext }: {
  worker: WorkerDetail;
  onClose: () => void;
  /** Leave after a saved face; the same as onClose unless given. */
  onDone?: () => void;
  onNext?: () => void;
}) {
  const [savedFor, setSavedFor] = useState<string | null>(null);
  if (savedFor === worker.workerId) return (
    <div className="mt-3 flex flex-col gap-3">
      <Notice tone="ok">Face saved for {worker.name} (worker {savedFor}). Kiosks receive the change on their next update.</Notice>
      <div className="flex flex-wrap gap-2">
        {onNext && <Button variant="primary" autoFocus onClick={onNext}>Enroll next person</Button>}
        <Button variant={onNext ? "secondary" : "primary"} onClick={onDone}>Done</Button>
      </div>
    </div>
  );
  if (!Number.isSafeInteger(worker.rosterSequence) || worker.rosterSequence < 1 || !worker.active) {
    return <Notice tone="crit">Enrollment needs a current active worker record. Reload before continuing.</Notice>;
  }
  // A new revision unmounts the entire capture, including camera, consent and asynchronous callbacks.
  return <Capture key={worker.workerId + "/" + worker.rosterSequence} worker={worker} onClose={onClose}
    onSaved={() => setSavedFor(worker.workerId)} />;
}

function Capture({ worker, onClose, onSaved }: { worker: WorkerDetail; onClose: () => void; onSaved: () => void }) {
  const save = useMutation(api.workers.saveTemplate);
  const [phase, setPhase] = useState<Phase>({ kind: "consent" });
  const [consent, setConsent] = useState(false);
  const consentAt = useRef<number | null>(null);
  const [hint, setHint] = useState<string>("Starting…");
  const [count, setCount] = useState(0);
  const video = useRef<HTMLVideoElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const engine = useRef<FaceEngine | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const closed = useRef(false); // cancelled or unmounted: a camera that starts late is stopped at once

  const stopCamera = () => {
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
  };
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
      stopCamera(); // the face engine is shared and cached per model (loadFaceEngine), so it is never disposed here
    };
  }, []);

  const expireConsent = () => {
    stopCamera();
    consentAt.current = null;
    setConsent(false);
    setPhase({ kind: "error", message: "Consent expired. Confirm it again before starting the camera.", retry: "consent" });
  };
  const consentExpired = () => {
    if (consentAt.current !== null && performance.now() - consentAt.current < consentMaxAgeMs) return false;
    expireConsent();
    return true;
  };

  const start = async () => {
    if (consentExpired()) return;
    setPhase({ kind: "loading" });
    setHint("Starting preview…");
    setCount(0);
    if (!navigator.mediaDevices?.getUserMedia)
      return setPhase({ kind: "error", message: "The camera only works over a secure (https) connection.", retry: "camera" });
    try {
      if (!engine.current) {
        const eng = await import("../../../face/web").then((m) => m.loadFaceEngine());
        if (closed.current) return; // cancelled or unmounted while loading
        engine.current = eng;
      }
    } catch (e) {
      if (!closed.current) setPhase({ kind: "error", message: modelErrorText(e), retry: "camera" });
      return;
    }
    if (consentExpired()) return;
    setPhase({ kind: "permission" });
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
      if (closed.current || consentExpired()) return s.getTracks().forEach((t) => t.stop());
      stream.current = s;
    } catch (e) {
      if (!closed.current) setPhase({ kind: "error", message: cameraErrorText(e), retry: "camera" });
      return;
    }
    setPhase({ kind: "capturing" });
  };

  const finish = async (frames: Float32Array[]) => {
    const { consistencyGate } = await import("../../../face/web");
    if (closed.current || consentExpired()) return;
    const gate = consistencyGate(frames);
    if (!gate.ok)
      return setPhase({ kind: "error", message: "The frames didn't look enough alike, usually from movement or changing light. Keep still and try again.", retry: "capture" });
    const age = performance.now() - consentAt.current!;
    setPhase({ kind: "saving" });
    try {
      await save({
        workerId: worker.workerId, expectedSequence: worker.rosterSequence,
        modelVersion: engine.current!.modelVersion,
        embeddings: frames.map((e) => Array.from(e)),
        consentAgeMs: Math.round(age),
      });
      onSaved();
    } catch (e) {
      const code = apiError(e)?.code;
      const restart = code === "CONSENT_STALE" || code === "INVALID_ARGUMENT";
      if (restart) {
        consentAt.current = null;
        setConsent(false);
      }
      setPhase({
        kind: "error",
        message: code === "QUALITY_REJECTED" ? "The frames didn't match each other well enough. Keep still in even light and try again." : errorText(e),
        retry: restart ? "consent" : "capture",
      });
    }
  };

  // Attach the stream and run the analyse loop while capturing.
  useEffect(() => {
    if (phase.kind !== "capturing") return;
    const v = video.current!;
    const camera = stream.current!;
    const frames: Float32Array[] = [];
    const grab = document.createElement("canvas");
    let stopped = false;
    let lastCapture = -Infinity;
    let frameRequest: number | undefined;
    let lastVideoTime = -1;
    let stallTimer: ReturnType<typeof setTimeout>;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (frameRequest !== undefined) v.cancelVideoFrameCallback(frameRequest);
      clearTimeout(stallTimer);
      clearTimeout(expiryTimer);
      camera.removeEventListener("inactive", disconnected);
      v.srcObject = null;
      stopCamera();
    };
    const fail = (message: string) => {
      if (stopped || closed.current) return;
      stop();
      setPhase({ kind: "error", message, retry: "camera" });
    };
    const disconnected = () => fail("The camera stopped sending video. Check the connection and try again.");
    const expiryTimer = setTimeout(() => {
      stop();
      expireConsent();
    }, Math.ceil(consentMaxAgeMs - (performance.now() - consentAt.current!)));
    const watchVideo = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(disconnected, 15_000);
    };
    camera.addEventListener("inactive", disconnected);
    v.srcObject = camera;
    watchVideo();
    const nextFrame = () => {
      if (typeof v.requestVideoFrameCallback === "function") frameRequest = v.requestVideoFrameCallback(() => void loop());
      else requestAnimationFrame(() => void loop());
    };
    const loop = async () => {
      const eng = engine.current;
      if (stopped || closed.current || !eng) return;
      // A frozen preview must never count as three independent captures.
      if (v.readyState >= 2 && v.videoWidth && v.videoHeight && v.currentTime !== lastVideoTime) {
        lastVideoTime = v.currentTime;
        watchVideo();
        let result;
        try {
          const { imageDataToRgb } = await import("../../../face/web");
          if (stopped || closed.current) return;
          grab.width = v.videoWidth;
          grab.height = v.videoHeight;
          const ctx = grab.getContext("2d", { willReadFrequently: true })!;
          ctx.drawImage(v, 0, 0);
          result = await eng.analyze(imageDataToRgb(ctx.getImageData(0, 0, grab.width, grab.height)));
        } catch {
          return fail("The face scanner stopped working. Try again.");
        }
        if (stopped || closed.current) return;
        drawBox(overlay.current, grab.width, grab.height, result.detection?.box ?? null, result.issue === null);
        if (result.issue) setHint(HINT[result.issue]);
        else if (result.embedding) {
          setHint("Hold still");
          const now = performance.now();
          if (now - lastCapture >= captureSpacingMs) {
            lastCapture = now;
            frames.push(result.embedding);
            setCount(frames.length);
            if (frames.length >= captureFrames) {
              stop();
              return void finish(frames);
            }
          }
        }
      }
      nextFrame();
    };
    void v.play().then(() => {
      if (!stopped) nextFrame();
    }, () => fail("The camera preview couldn't start. Check browser permissions and try again."));
    return stop;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- finish reads refs only
  }, [phase.kind]);

  const cancel = () => {
    closed.current = true;
    stopCamera();
    onClose();
  };

  return (
    <section aria-labelledby="enroll-title" className="mx-auto max-w-xl rounded-xl border border-line bg-surface p-5">
      <h2 id="enroll-title" className="text-xl font-bold tracking-tight">
        Enroll {worker.name}'s face · Worker {worker.workerId}
      </h2>

      {phase.kind === "consent" && (
        <div className="mt-3 flex flex-col gap-4">
          <p className="text-[15px]">
            Ask {worker.name} first. The camera takes {captureFrames} quick frames and keeps only a face template (a list of numbers). No photo is
            stored anywhere. The template can be deleted from this page at any time.
          </p>
          <Checkbox
            checked={consent}
            onChange={(v) => {
              setConsent(v);
              consentAt.current = v ? performance.now() : null;
            }}
            label={`${worker.name} agrees to have a face template saved for clocking in and out.`}
            hint={`Consent is valid for ${consentMaxAgeMs / 60_000} minutes.`}
          />
          <div className="flex gap-2">
            <Button variant="primary" disabled={!consent} onClick={() => void start()}>
              Start camera
            </Button>
            <Button variant="quiet" onClick={cancel}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {(phase.kind === "loading" || phase.kind === "permission" || phase.kind === "saving") && (
        <div className="mt-4">
          <div role="status" className="rounded-lg bg-info-bg p-4">
            <p className="font-semibold">
              {phase.kind === "loading" ? "Loading and verifying face models…" : phase.kind === "permission" ? "Waiting for camera access…" : "Saving face template…"}
            </p>
            <p className="mt-1 text-sm">
              {phase.kind === "loading"
                ? "The first download can take a moment. The camera stays off until verification finishes."
                : phase.kind === "permission"
                  ? "Choose Allow if the browser asks to use your camera."
                  : "The camera is off. Wait for confirmation before leaving this page."}
            </p>
          </div>
          {phase.kind !== "saving" && <Button variant="quiet" className="mt-2" onClick={cancel}>Cancel</Button>}
        </div>
      )}

      {phase.kind === "capturing" && (
        <div className="mt-3">
          <div className="relative aspect-[4/3] overflow-hidden rounded-lg bg-ink">
            <video ref={video} muted playsInline className="size-full -scale-x-100 object-contain" aria-label="Camera preview" />
            <canvas ref={overlay} aria-hidden className="pointer-events-none absolute inset-0 size-full -scale-x-100 object-contain" />
          </div>
          <div className="mt-3 flex items-center justify-between gap-3" aria-live="polite">
            <p className="text-lg font-semibold">{hint}</p>
            <p className="shrink-0 text-sm tabular-nums">{count} of {captureFrames} frames</p>
          </div>
          <p className="mt-1 text-[13px] text-muted">Look straight at the camera in even light. Glasses are fine. Remove hats or masks.</p>
          <Button variant="quiet" className="mt-2 -ml-3" onClick={cancel}>Cancel</Button>
        </div>
      )}

      {phase.kind === "error" && (
        <div className="mt-3 flex flex-col gap-3">
          <Notice tone="crit">{phase.message}</Notice>
          <div className="flex gap-2">
            <Button variant="primary" onClick={() => (phase.retry === "consent" ? setPhase({ kind: "consent" }) : void start())}>
              {phase.retry === "consent" ? "Confirm consent again" : "Try again"}
            </Button>
            <Button variant="quiet" onClick={cancel}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

function drawBox(canvas: HTMLCanvasElement | null, w: number, h: number, box: [number, number, number, number] | null, good: boolean) {
  if (!canvas) return;
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, w, h);
  if (!box) return;
  ctx.lineWidth = Math.max(3, w / 160);
  ctx.strokeStyle = good ? "#2fbf71" : "#f5b83d";
  ctx.strokeRect(box[0], box[1], box[2] - box[0], box[3] - box[1]);
}
