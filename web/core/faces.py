"""Face operations shared by teacher enrolment and attendance."""
import base64
from io import BytesIO
import math
import threading

import numpy as np
from PIL import Image

from . import face_templates as templates
from .face_engine import FaceEngine, InvalidFrame, default_engine
from .store import Problem, require


# OpenCV shares its detector and recognizer across requests.
_inference_lock = threading.Lock()


def decode_frame(encoded):
    require(isinstance(encoded, str) and encoded.startswith("data:image/jpeg;base64,"), "需要摄像头画面。")
    try:
        raw = base64.b64decode(encoded.split(",", 1)[1], validate=True)
        with Image.open(BytesIO(raw), formats=["JPEG"]) as img:
            require(100 <= img.width <= 1280 and 100 <= img.height <= 1280, "画面尺寸不合适。")
            return np.array(img.convert("RGB"))[:, :, ::-1].copy()
    except (ValueError, OSError, Image.DecompressionBombError) as exc:
        raise Problem("画面无效，请重新拍摄。", 422) from exc


class FaceService:
    def __init__(self, engine: FaceEngine | None = None):
        self.engine = engine if engine is not None else default_engine()
        self.profile = self.engine.profile

    def extract(self, image, *, for_attendance=False):
        """Run inference outside the database transaction."""
        frame = decode_frame(image)
        try:
            # Engines without a queue-specific policy keep strict single-face checks.
            extract = self.engine.extract
            if for_attendance:
                extract = getattr(self.engine, "extract_for_attendance", extract)
            with _inference_lock:
                vec = np.asarray(extract(frame), dtype=np.float32)
        except InvalidFrame as exc:
            raise Problem(str(exc), 422) from exc
        except Exception as exc:
            raise Problem("无法读取画面或模型，请检查本机模型和摄像头。", 503) from exc
        require(vec.shape == (self.profile.dimensions,) and np.isfinite(vec).all() and vec.any(),
                "人脸特征无效。", 422)
        return vec

    def _scores(self, db, cid, probe, exclude=None):
        scores = []
        for number, saved in templates.classmates(db, cid, self.profile, exclude):
            if saved is None:
                # Allow re-enrolment one person at a time, but never identify against
                # an incomplete set of enrolled students during a model change.
                require(exclude is not None, "班内存在其他模型的模板，请先重新录入或移除，或使用手动签到。", 409)
                continue
            try:
                score = float(self.engine.similarity(probe, saved))
            except Exception as exc:
                raise Problem("人脸比对失败，请使用手动签到。", 503) from exc
            require(math.isfinite(score), "人脸比对结果无效，请使用手动签到。", 503)
            scores.append((score, number))
        return sorted(scores, reverse=True)

    def register(self, db, cid, number, probe):
        matches = self._scores(db, cid, probe, exclude=number)
        require(not matches or matches[0][0] < self.profile.duplicate_threshold,
                "与其他学生的人脸相似，请核对身份。", 409)
        templates.save(db, cid, number, self.profile, probe)

    def remove(self, db, cid, number):
        templates.remove(db, cid, number)

    def identify(self, db, cid, probe):
        scores = self._scores(db, cid, probe)
        require(scores, "该班尚未录入人脸，请使用手动签到。", 422)
        best, number = scores[0]
        require(best >= self.profile.match_threshold and
                (len(scores) == 1 or best - scores[1][0] >= self.profile.min_gap),
                "没有明确匹配，请重新拍摄或使用手动签到。", 422)
        return number
