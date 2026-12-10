"""FW Gatekeeper v2 face pipeline (CONTRACT.md section 7.7)."""
from .constants import load_constants
from .detect import Detection
from .liveness import LivenessChecker, LivenessResult, NullLiveness
from .matcher import FreshFaceMatcher, MatchResult
from .models import ModelDigestMismatch
from .pipeline import FacePipeline, FrameAnalysis
from .quality import QualityIssue, consistency_gate, cosine, mean_template

__all__ = [
    "FacePipeline", "Detection", "FrameAnalysis", "QualityIssue", "FreshFaceMatcher", "MatchResult",
    "consistency_gate", "mean_template", "cosine", "load_constants", "LivenessChecker", "NullLiveness",
    "LivenessResult", "ModelDigestMismatch", "__version__",
]
__version__ = "2.0.0.dev0"
