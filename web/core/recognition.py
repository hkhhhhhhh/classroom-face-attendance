"""OpenCV YuNet / SFace, adapted from AttendSmart. Local verified weights only."""
import hashlib
from pathlib import Path
import cv2
import numpy as np
from .face_engine import InvalidFrame

MODELS_DIR = Path(__file__).resolve().parents[2] / "models"
YUNET_PATH = MODELS_DIR / "face_detection_yunet_2023mar.onnx"
SFACE_PATH = MODELS_DIR / "face_recognition_sface_2021dec.onnx"
HASHES = {
    YUNET_PATH: "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
    SFACE_PATH: "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79",
}
_detector = _recognizer = None
BLUR_THRESHOLD = 75.0
# Conservative starting values for the classroom queue. Face size is a
# framing cue, not a physical distance measurement.
MIN_FACE_FRACTION = .22
CENTER_TOLERANCE = .25
MIN_AREA_RATIO = 2.25
MAX_SECOND_HEIGHT_RATIO = .80
MULTI_FACE_HINT = "检测到多人，请当前同学靠近摄像头并居中，其他同学稍往后站。"


def verified_model(path):
    """Let Python handle Unicode paths, then pass the verified bytes to OpenCV."""
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != HASHES[path]:
        raise RuntimeError("人脸模型校验失败")
    return np.frombuffer(raw, dtype=np.uint8)


def _get_detector() -> cv2.FaceDetectorYN:
    """Return (lazily initialised) YuNet face detector."""
    global _detector
    if _detector is None:
        _detector = cv2.FaceDetectorYN.create(
            "onnx",
            verified_model(YUNET_PATH),
            [],
            (320, 320),
            score_threshold=0.70,
            nms_threshold=0.30,
            top_k=5_000,
        )
    return _detector


def _get_recognizer() -> cv2.FaceRecognizerSF:
    """Return (lazily initialised) SFace face recognizer."""
    global _recognizer
    if _recognizer is None:
        _recognizer = cv2.FaceRecognizerSF.create("onnx", verified_model(SFACE_PATH), [])
    return _recognizer


def is_blurry(img_bgr: np.ndarray) -> bool:
    """Return True if image Laplacian variance is below the blur threshold."""
    gray = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2GRAY)
    return float(cv2.Laplacian(gray, cv2.CV_64F).var()) < BLUR_THRESHOLD


# ─── Internal: Face Detection ──────────────────────────────────────────────────
def _detect_faces(img_bgr: np.ndarray) -> np.ndarray | None:
    """
    Run YuNet on an image and return the raw detections array.

    Each row: [x, y, w, h, re_x, re_y, le_x, le_y, no_x, no_y,
               rmo_x, rmo_y, lmo_x, lmo_y, score]
    Returns None if no faces found.
    """
    detector = _get_detector()
    h, w = img_bgr.shape[:2]
    detector.setInputSize((w, h))
    _, faces = detector.detect(img_bgr)
    return faces   # None or ndarray shape (N, 15)


def _attendance_face(faces: np.ndarray, width: int, height: int) -> np.ndarray:
    """Choose one foreground detection by geometry, before looking up identities."""
    boxes = faces[:, :4]
    if not np.isfinite(faces).all() or (boxes[:, 2:] <= 0).any():
        raise InvalidFrame(MULTI_FACE_HINT if len(faces) > 1 else "请正对摄像头，保持面部完整。")
    areas = boxes[:, 2] * boxes[:, 3]
    i = int(areas.argmax())
    x, y, w, h = boxes[i]
    centered = (abs((x + w/2)/width - .5) <= CENTER_TOLERANCE and
                abs((y + h/2)/height - .5) <= CENTER_TOLERANCE)
    complete = x >= 0 and y >= 0 and x+w <= width and y+h <= height
    close = min(w, h) >= MIN_FACE_FRACTION * min(width, height)
    if not (centered and complete and close):
        raise InvalidFrame(MULTI_FACE_HINT if len(faces) > 1 else "请靠近摄像头，将脸部完整置于画面中央。")
    # A cropped side profile may be narrow but still as tall as the main face.
    # Never fall through to a background face if the largest is unsuitable.
    for j, (ox, oy, ow, oh) in enumerate(boxes):
        if j == i:
            continue
        center_inside = x <= ox+ow/2 <= x+w and y <= oy+oh/2 <= y+h
        if areas[i] < MIN_AREA_RATIO * areas[j] or oh >= MAX_SECOND_HEIGHT_RATIO*h or center_inside:
            raise InvalidFrame(MULTI_FACE_HINT)
    return faces[i]


def get_embedding(img_bgr: np.ndarray, *, for_attendance=False) -> np.ndarray:
    """
    Extract a face embedding vector from img_bgr using SFace.

    Returns an L2-normalised float32 numpy array.
    Raise InvalidFrame before encoding if the frame is unsuitable.
    """
    faces = _detect_faces(img_bgr)
    if faces is None or len(faces) == 0:
        raise InvalidFrame("未检测到人脸，请正对摄像头。")
    if for_attendance:
        face = _attendance_face(faces, img_bgr.shape[1], img_bgr.shape[0])
        x, y, w, h = map(int, face[:4])
        # A sharp background must not hide a blurry foreground face.
        quality_region = img_bgr[y:y+h, x:x+w]
    else:
        if len(faces) > 1:
            raise InvalidFrame("录入时检测到多人，请靠近摄像头，其他同学暂时退出画面。")
        face = faces[0]
        quality_region = img_bgr
    if is_blurry(quality_region):
        raise InvalidFrame("画面模糊，请保持稳定并改善光线。")

    recognizer = _get_recognizer()

    aligned_face = recognizer.alignCrop(img_bgr, face)
    raw_feature  = recognizer.feature(aligned_face)     # shape (1, 128)

    flat = raw_feature.flatten().astype(np.float32)
    norm = np.linalg.norm(flat)
    if norm > 0:
        flat /= norm
    return flat


# ─── Cosine Similarity ─────────────────────────────────────────────────────────
def cosine_similarity(emb1: np.ndarray, emb2: np.ndarray) -> float:
    """
    Dot product of two L2-normalised vectors equals cosine similarity.
    Result is in [-1, 1]; higher is more similar.
    """
    return float(np.dot(emb1.flatten(), emb2.flatten()))


# ─── Live Recognition ──────────────────────────────────────────────────────────
