"""Local image handling and Windows per-user data protection. Never write frames."""
import base64
import ctypes as ct
from io import BytesIO
import threading
import numpy as np
from PIL import Image
from . import recognition
from .store import require, Problem


class Blob(ct.Structure):
    _fields_ = [("size", ct.c_uint32), ("ptr", ct.c_void_p)]


def protect(data, decrypt=False):
    # CryptProtectData defaults to the current Windows user. Never fall back to plaintext.
    raw = ct.create_string_buffer(data)
    src, dst = Blob(len(data), ct.addressof(raw)), Blob()
    fn = ct.windll.crypt32.CryptUnprotectData if decrypt else ct.windll.crypt32.CryptProtectData
    ok = fn(ct.byref(src), None, None, None, None, 1, ct.byref(dst))
    require(ok, "当前 Windows 用户无法处理该人脸模板，请使用手动签到。", 503)
    try:
        return ct.string_at(dst.ptr, dst.size)
    finally:
        ct.windll.kernel32.LocalFree(ct.c_void_p(dst.ptr))


lock = threading.Lock()


def feature(encoded):
    require(isinstance(encoded, str) and encoded.startswith("data:image/jpeg;base64,"), "需要摄像头画面。")
    try:
        raw = base64.b64decode(encoded.split(",", 1)[1], validate=True)
        with Image.open(BytesIO(raw), formats=["JPEG"]) as img:
            require(100 <= img.width <= 1280 and 100 <= img.height <= 1280, "画面尺寸不合适。")
            frame = np.array(img.convert("RGB"))[:, :, ::-1].copy()
        with lock:
            require(not recognition.is_blurry(frame), "画面模糊，请保持稳定并改善光线。", 422)
            vec = recognition.get_embedding(frame)
            require(vec.shape == (128,) and np.isfinite(vec).all(), "人脸特征无效。", 422)
            return vec
    except Problem:
        raise
    except ValueError:
        raise Problem("请确保画面中只有一张清晰的正脸。", 422)
    except Exception:
        raise Problem("无法读取画面或模型，请检查本机模型和摄像头。", 503)


def ranking(db, cid, vector, exclude=None):
    rows = db.execute("SELECT number,feature FROM roster WHERE course=? AND feature IS NOT NULL", (cid,))
    scores = []
    for row in rows:
        if row["number"] == exclude:
            continue
        vec = np.frombuffer(protect(row["feature"], decrypt=True), dtype=np.float32)
        require(vec.size == 128 and np.isfinite(vec).all(), "模板读取失败，请重新录入。")
        scores.append((recognition.cosine_similarity(vector, vec), row["number"]))
    return sorted(scores, reverse=True)


def candidate(scores):
    require(scores, "该班尚未录入人脸，请使用手动签到。", 422)
    require(scores[0][0] >= .50 and (len(scores) == 1 or scores[0][0]-scores[1][0] >= .08),
            "没有明确匹配，请重新拍摄或使用手动签到。", 422)
    return scores[0][1]
