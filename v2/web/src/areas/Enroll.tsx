// Browser enrollment (R-ENROLL-*, R-BIO-01): consent -> camera -> 3 good frames -> save template.
// Lazy chunk: face/web and onnxruntime-web load only when this screen opens (CONTRACT §7.8).
import { useMutation } from "convex/react";
import { useEffect, useRef, useState } from "react";
import { C, type WorkerDetail } from "../../../domain";
import type { FaceEngine, QualityIssue } from "../../../face/web";
import { api } from "../convex";
import { apiError, errorText } from "../lib/errors";
import { Button, Checkbox, cx, Notice } from "../ui";

type Phase =
  | { kind: "consent" }
  | { kind: "starting" }
  | { kind: "capturing" }
  | { kind: "saving" }
  | { kind: "done" }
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
  return e instanceof Error && e.message.includes("MODEL_DIGEST_MISMATCH")
    ? "The face models didn't download correctly. Reload the page and try again."
    : "The face models didn't load. Check the connection and try again.";
}

const { captureFrames, captureSpacingMs, consentMaxAgeMs } = C.enrollment;

export default function Enroll({ worker, onClose }: { worker: WorkerDetail; onClose: () => void }) {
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
  const frames = useRef<Float32Array[]>([]);
  const closed = useRef(false); // cancelled or unmounted: a camera that starts late is stopped at once
  const analyzing = useRef<Promise<unknown>>(Promise.resolve()); // the engine is disposed only after this settles

  const stopCamera = () => {
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
  };
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
      stopCamera();
      const eng = engine.current;
      void analyzing.current.then(() => eng?.dispose());
    };
  }, []);

  const start = async () => {
    setPhase({ kind: "starting" });
    frames.current = [];
    setCount(0);
    if (!navigator.mediaDevices?.getUserMedia)
      return setPhase({ kind: "error", message: "The camera only works over a secure (https) connection.", retry: "camera" });
    try {
      if (!stream.current) {
        const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
        if (closed.current) return s.getTracks().forEach((t) => t.stop());
        stream.current = s;
      }
    } catch (e) {
      return setPhase({ kind: "error", message: cameraErrorText(e), retry: "camera" });
    }
    try {
      if (!engine.current) {
        const eng = await import("../../../face/web").then((m) => m.loadFaceEngine());
        // Cancelled or unmounted while loading: the unmount cleanup saw no engine, so dispose this one here.
        if (closed.current) return void eng.dispose();
        engine.current = eng;
      }
    } catch (e) {
      stopCamera();
      return setPhase({ kind: "error", message: modelErrorText(e), retry: "camera" });
    }
    setPhase({ kind: "capturing" });
  };

  const finish = async () => {
    const { consistencyGate } = await import("../../../face/web");
    const gate = consistencyGate(frames.current);
    if (!gate.ok)
      return setPhase({ kind: "error", message: "The frames didn't look enough alike, usually from movement or changing light. Keep still and try again.", retry: "capture" });
    const age = performance.now() - (consentAt.current ?? 0);
    if (consentAt.current == null || age > consentMaxAgeMs) {
      setConsent(false);
      return setPhase({ kind: "error", message: `Consent is more than ${consentMaxAgeMs / 60_000} minutes old. Confirm it again.`, retry: "consent" });
    }
    setPhase({ kind: "saving" });
    try {
      await save({
        workerId: worker.workerId,
        modelVersion: engine.current!.modelVersion,
        embeddings: frames.current.map((e) => Array.from(e)),
        consentAgeMs: Math.round(age),
      });
      stopCamera();
      setPhase({ kind: "done" });
    } catch (e) {
      const code = apiError(e)?.code;
      if (code === "CONSENT_STALE") setConsent(false);
      setPhase({
        kind: "error",
        message: code === "QUALITY_REJECTED" ? "The frames didn't match each other well enough. Keep still in even light and try again." : errorText(e),
        retry: code === "CONSENT_STALE" ? "consent" : "capture",
      });
    }
  };

  // Attach the stream and run the analyse loop while capturing.
  useEffect(() => {
    if (phase.kind !== "capturing") return;
    const v = video.current!;
    v.srcObject = stream.current;
    void v.play().catch(() => undefined);
    const grab = document.createElement("canvas");
    let stopped = false;
    let lastCapture = 0;
    const loop = async () => {
      const eng = engine.current;
      if (stopped || !eng) return;
      if (v.readyState >= 2 && v.videoWidth) {
        grab.width = v.videoWidth;
        grab.height = v.videoHeight;
        const ctx = grab.getContext("2d", { willReadFrequently: true })!;
        ctx.drawImage(v, 0, 0);
        let result;
        try {
          const { imageDataToRgb } = await import("../../../face/web");
          if (stopped) return;
          const pending = eng.analyze(imageDataToRgb(ctx.getImageData(0, 0, grab.width, grab.height)));
          analyzing.current = pending.catch(() => undefined);
          result = await pending;
        } catch {
          if (!stopped) setPhase({ kind: "error", message: "The face scanner stopped working. Try again.", retry: "capture" });
          return;
        }
        if (stopped) return;
        drawBox(overlay.current, grab.width, grab.height, result.detection?.box ?? null, result.issue === null);
        if (result.issue) setHint(HINT[result.issue]);
        else if (result.embedding) {
          setHint("Hold still");
          const now = performance.now();
          if (now - lastCapture >= captureSpacingMs) {
            lastCapture = now;
            frames.current.push(result.embedding);
            setCount(frames.current.length);
            if (frames.current.length >= captureFrames) return void finish();
          }
        }
      }
      requestAnimationFrame(() => void loop());
    };
    void loop();
    return () => {
      stopped = true;
    };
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
        Enroll {worker.name}'s face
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

      {(phase.kind === "starting" || phase.kind === "capturing" || phase.kind === "saving") && (
        <div className="mt-3">
          <div className="relative aspect-[4/3] overflow-hidden rounded-lg bg-ink">
            <video ref={video} muted playsInline className="size-full -scale-x-100 object-cover" aria-label="Camera preview" />
            <canvas ref={overlay} aria-hidden className="pointer-events-none absolute inset-0 size-full -scale-x-100" />
            {phase.kind === "starting" && (
              <p className="absolute inset-0 grid place-items-center px-6 text-center text-white">Starting the camera and loading face models. The first time takes a few seconds.</p>
            )}
          </div>
          <div className="mt-3 flex items-center justify-between gap-3" aria-live="polite">
            <p className="text-lg font-semibold">{phase.kind === "saving" ? "Saving…" : phase.kind === "capturing" ? hint : "Getting ready…"}</p>
            <p className="flex items-center gap-1.5" aria-label={`${count} of ${captureFrames} frames`}>
              {Array.from({ length: captureFrames }, (_, i) => (
                <span key={i} className={cx("size-3 rounded-full", i < count ? "bg-ok" : "bg-line")} />
              ))}
            </p>
          </div>
          <p className="mt-1 text-[13px] text-muted">Look straight at the camera in even light. Glasses are fine; remove hats or masks.</p>
          <Button variant="quiet" className="mt-2 -ml-3" onClick={cancel}>
            Cancel
          </Button>
        </div>
      )}

      {phase.kind === "done" && (
        <div className="mt-3 flex flex-col gap-3">
          <Notice tone="ok">Face saved. Kiosks recognize {worker.name} after their next update, usually within a minute.</Notice>
          <div>
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          </div>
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
