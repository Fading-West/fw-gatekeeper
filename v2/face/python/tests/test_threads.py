"""Both models run with worker threads that sleep between runs (an idle kiosk must not keep every core busy)."""
from fwg_face import FacePipeline, pipeline


def test_both_sessions_turn_off_thread_spinning(monkeypatch, tmp_path):
    seen = []
    monkeypatch.setattr(pipeline, "ensure_model", lambda spec, model_dir, download: model_dir / spec["file"])
    monkeypatch.setattr(pipeline.ort, "InferenceSession", lambda path, opts, providers: seen.append(opts))
    FacePipeline(tmp_path, download=False)
    assert [o.get_session_config_entry("session.intra_op.allow_spinning") for o in seen] == ["0", "0"]
