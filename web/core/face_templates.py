"""Encrypted, versioned templates in the original roster.feature column."""
import ctypes as ct
import numpy as np

from .face_engine import LEGACY_KEY, Profile
from .store import features, require, set_feature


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


MAGIC = b"FT1\0"


def save(db, cid, number, profile: Profile, vector):
    # Encrypt the format and the engine identity together with the vector.
    header = MAGIC + profile.template_key.encode("ascii") + b"\0"
    encrypted = protect(header + vector.astype("<f4", copy=False).tobytes())
    set_feature(db, cid, number, encrypted)


def remove(db, cid, number):
    set_feature(db, cid, number, None)


def load(encrypted, profile: Profile):
    """None means another model. Corrupt data must fail closed."""
    data = protect(encrypted, decrypt=True)
    invalid = "模板读取失败，请重新录入。"
    if data.startswith(MAGIC):
        key, sep, raw = data[len(MAGIC):].partition(b"\0")
        require(sep and key and raw, invalid, 422)
    else:
        # The original application saved 128 little-endian floats without a header.
        require(len(data) == 128 * 4, invalid, 422)
        key, raw = LEGACY_KEY.encode("ascii"), data
    if key != profile.template_key.encode("ascii"):
        return None
    require(len(raw) == 4 * profile.dimensions, invalid, 422)
    vec = np.frombuffer(raw, dtype="<f4")
    require(np.isfinite(vec).all() and vec.any(), invalid, 422)
    return vec


def classmates(db, cid, profile: Profile, exclude=None):
    for row in features(db, cid):
        if row["number"] != exclude:
            yield row["number"], load(row["feature"], profile)
