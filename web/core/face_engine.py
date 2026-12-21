"""Contract for local face encoders. Only the server selects the engine."""
from dataclasses import dataclass
from math import isfinite
from typing import Protocol
import re

import numpy as np


@dataclass(frozen=True)
class Profile:
    # Change the version whenever weights, preprocessing or vector semantics change.
    model: str
    version: str
    dimensions: int
    match_threshold: float
    min_gap: float
    duplicate_threshold: float

    def __post_init__(self):
        if not all(re.fullmatch(r"[a-zA-Z0-9_.-]{1,80}", s) for s in (self.model, self.version)):
            raise ValueError("Invalid face model or version")
        if type(self.dimensions) is not int or self.dimensions <= 0:
            raise ValueError("Invalid embedding size")
        thresholds = (self.match_threshold, self.min_gap, self.duplicate_threshold)
        if not all(map(isfinite, thresholds)) or self.min_gap <= 0:
            raise ValueError("Invalid face thresholds")

    @property
    def template_key(self) -> str:
        return f"{self.model}:{self.version}:{self.dimensions}"


class InvalidFrame(ValueError):
    """A safe, user-facing instruction about image quality or face count."""


class FaceEngine(Protocol):
    profile: Profile

    def extract(self, bgr: np.ndarray) -> np.ndarray:
        """Strict single-face extraction for enrolment and default attendance."""
        ...

    def similarity(self, probe: np.ndarray, saved: np.ndarray) -> float:
        """Return a finite score. Larger means more similar."""
        ...


# Unlabelled templates from the first web release always belong to this exact profile.
LEGACY_KEY = "yunet-sface:2023mar-2021dec-v1:128"


class SFaceEngine:
    profile = Profile("yunet-sface", "2023mar-2021dec-v1", 128,
                      match_threshold=.50, min_gap=.08, duplicate_threshold=.42)

    def extract(self, bgr):
        from . import recognition
        return recognition.get_embedding(bgr)

    def extract_for_attendance(self, bgr):
        from . import recognition
        return recognition.get_embedding(bgr, for_attendance=True)

    def similarity(self, probe, saved):
        from . import recognition
        return recognition.cosine_similarity(probe, saved)


def default_engine() -> FaceEngine:
    return SFaceEngine()
