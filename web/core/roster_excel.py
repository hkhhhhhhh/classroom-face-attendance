"""Read the first worksheet of a small two-column XLSX, without extracting files."""
import base64
import io
import posixpath
import re
import zipfile
import zlib
from xml.etree import ElementTree as ET

from .store import Problem, parse_roster, require


def _xml(book, path):
    info = book.getinfo(path)
    require(info.file_size <= 4_000_000 and info.compress_type in (0, 8), "表格过大或压缩方式不支持。")
    raw = book.read(info)
    require(b"\x00" not in raw and b"<!DOCTYPE" not in raw and b"<!ENTITY" not in raw,
            "不支持该工作簿的 XML 格式。")
    return ET.fromstring(raw.decode("utf-8-sig"))


def _text(item):
    return "".join(t.text or "" for t in item.findall("./{*}t") + item.findall("./{*}r/{*}t"))


def _sheet(book):
    sheet = _xml(book, "xl/workbook.xml").find("./{*}sheets/{*}sheet")
    require(sheet is not None, "没有可读取的工作表。")
    rid = next(v for k, v in sheet.attrib.items() if k.endswith("}id"))
    rels = _xml(book, "xl/_rels/workbook.xml.rels")
    target = next(r.attrib["Target"] for r in rels if r.get("Id") == rid and
                  r.get("Type", "").endswith("/worksheet") and r.get("TargetMode") != "External")
    path = posixpath.normpath(posixpath.join("xl", target)).lstrip("/")
    require(path.startswith("xl/worksheets/"), "首张表必须是普通工作表。")
    return _xml(book, path)


def _read(book):
    names = book.namelist()
    require(len(names) <= 256 and len(set(names)) == len(names), "工作簿结构复杂，请只保留名单工作表。")
    strings = []
    if "xl/sharedStrings.xml" in names:
        strings = [_text(i) for i in _xml(book, "xl/sharedStrings.xml").findall("./{*}si")]
    styles = []
    if "xl/styles.xml" in names:
        xml = _xml(book, "xl/styles.xml")
        formats = {n.get("numFmtId"): n.get("formatCode") for n in xml.findall("./{*}numFmts/{*}numFmt")}
        styles = [formats.get(n.get("numFmtId"), n.get("numFmtId", "0"))
                  for n in xml.findall("./{*}cellXfs/{*}xf")]
    lines = []
    seen = set()
    for i, row in enumerate(_sheet(book).findall("./{*}sheetData/{*}row"), 1):
        label = f'第 {int(row.get("r", i))} 行'
        pair = {}
        for cell in row.findall("./{*}c"):
            require(cell.find("./{*}f") is None, label + "含公式，请粘贴为值再导入。")
            kind = cell.get("t", "n")
            value = cell.findtext("./{*}v", "")
            if kind == "inlineStr":
                inline = cell.find("./{*}is")
                value = _text(inline) if inline is not None else ""
            elif kind == "s":
                require(value.isdecimal(), label + "文本索引无效。")
                value = strings[int(value)]
            elif kind == "n" and value:
                require(re.fullmatch(r"[0-9]{1,15}", value), label + "学号请用文本格式，避免丢失精度。")
                style = int(cell.get("s", 0))
                require(0 <= style < len(styles) or style == 0, label + "单元格格式无效。")
                fmt = styles[style] if styles else "0"
                if re.fullmatch("0{1,32}", fmt):
                    value = value.zfill(len(fmt))
                else:
                    require(fmt in ("1", "49", "General", "@"), label + "请将学号转成文本。")
            else:
                require(kind == "str" or not value, label + "请使用文本或整数。")
            value = value.strip()
            if not value:
                continue
            col = re.fullmatch(r"([AB])[1-9]\d*", cell.get("r", ""))
            require(col and col[1] not in pair, label + "请只保留 A 列学号和 B 列姓名。")
            require(value.isprintable(), label + "请删除单元格内的换行等控制字符。")
            pair[col[1]] = value
        if not pair or (not lines and pair == {"A": "学号", "B": "姓名"}):
            continue
        require(len(pair) == 2, label + "缺少学号或姓名。")
        number, name = pair["A"], pair["B"]
        require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}", number), label + "学号格式有误。")
        require(number not in seen, label + "学号重复。")
        require(len(name) <= 50 and not name.startswith((",", "，")), label + "姓名格式有误。")
        seen.add(number)
        lines.append(number + " " + name)
        require(len(lines) <= 1000, "每个班级最多 1000 人。")
    roster = "\n".join(lines)
    return {"size": len(parse_roster(roster)), "roster": roster}


def preview(encoded):
    require(isinstance(encoded, str) and 0 < len(encoded) <= 480000, "请选择不超过 350 KB 的 .xlsx 名单。")
    try:
        raw = base64.b64decode(encoded, validate=True)
        require(len(raw) <= 350 * 1024, "文件超过 350 KB，请只保留名单。")
        with zipfile.ZipFile(io.BytesIO(raw)) as book:
            return _read(book)
    except (ValueError, KeyError, IndexError, StopIteration, ET.ParseError, TypeError, RuntimeError,
            zipfile.BadZipFile, zlib.error, EOFError, OverflowError) as exc:
        raise Problem("无法读取表格，请使用未加密的 .xlsx 文件，首张表只放学号和姓名。") from exc
