"""
Financial Calculation Engine - Safe Pure-Python XLSX Spreadsheet Reader
Converts .xlsx workbooks into sanitized CSV bytes using only Python stdlib
(zipfile + xml.etree.ElementTree), avoiding heavy/paid dependencies while enforcing
zip-bomb limits, row caps, and Excel serial date formatting.
"""

import csv
import io
import re
import zipfile
import xml.etree.ElementTree as ET
from datetime import date, timedelta
from typing import Dict, List, Optional, Tuple

from .base_adapter import sanitize_csv_text_cell

MAX_XLSX_FILE_BYTES = 10 * 1024 * 1024  # 10 MiB compressed upload
MAX_XLSX_UNCOMPRESSED_BYTES = 35 * 1024 * 1024  # Zip-bomb guard
MAX_XLSX_ENTRIES = 256
MAX_XLSX_COMPRESSION_RATIO = 100
MAX_XLSX_ROWS = 50_000
_EXCEL_EPOCH = date(1899, 12, 30)
_CELL_REF_RE = re.compile(r"^([A-Z]+)(\d+)$")
_CSV_FORMULA_TRIGGER_PREFIXES = ("=", "+", "-", "@", "\t", "\r")


def _sanitize_csv_cell(val: Optional[str]) -> str:
    """Sanitizes text cells against CSV formula injection while preserving valid numeric inputs."""
    if val is None:
        return ""
    raw_str = str(val)
    has_leading_control = raw_str.startswith(("\t", "\r"))
    cleaned, _ = sanitize_csv_text_cell(raw_str)
    if has_leading_control or raw_str.lstrip().startswith(("=", "@")):
        while cleaned and cleaned[0] in _CSV_FORMULA_TRIGGER_PREFIXES:
            cleaned = cleaned.lstrip("=+-@\t\r").strip()
    else:
        while cleaned and cleaned[0] in ("=", "@", "\t", "\r"):
            cleaned = cleaned.lstrip("=@\t\r").strip()
        while cleaned and cleaned[0] in ("+", "-"):
            next_cleaned, disarmed = sanitize_csv_text_cell(cleaned)
            if not disarmed:
                break
            cleaned = next_cleaned
    return cleaned


def _col_letters_to_index(col_letters: str) -> int:
    idx = 0
    for ch in col_letters.upper():
        if "A" <= ch <= "Z":
            idx = idx * 26 + (ord(ch) - ord("A") + 1)
    return max(0, idx - 1)


def _strip_ns(tag: str) -> str:
    return tag.split("}", 1)[-1] if "}" in tag else tag


_DTD_OR_ENTITY_RE = re.compile(rb"<!(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)


def _read_zip_member_bounded(zf: zipfile.ZipFile, name: str, remaining_budget: List[int]) -> bytes:
    info = zf.getinfo(name)
    if info.file_size > remaining_budget[0]:
        raise ValueError("XLSX archive exceeds uncompressed size safety limit")
    if (
        isinstance(info.compress_size, (int, float))
        and isinstance(info.file_size, (int, float))
        and info.compress_size > 0
        and info.file_size > 1024
        and (info.file_size / info.compress_size) > MAX_XLSX_COMPRESSION_RATIO
    ):
        raise ValueError("XLSX archive compression ratio exceeds zip-bomb safety limit")
    chunks: List[bytes] = []
    total_read = 0
    chunk_size = 65_536
    with zf.open(name, "r") as member:
        while True:
            chunk = member.read(chunk_size)
            if not chunk:
                break
            total_read += len(chunk)
            if total_read > remaining_budget[0]:
                raise ValueError("XLSX archive exceeds uncompressed size safety limit")
            chunks.append(chunk)
    remaining_budget[0] -= total_read
    return b"".join(chunks)


def _parse_xml_safe(xml_bytes: bytes) -> ET.Element:
    normalized_probe = xml_bytes[:4096].replace(b"\x00", b"")
    if _DTD_OR_ENTITY_RE.search(normalized_probe) or _DTD_OR_ENTITY_RE.search(xml_bytes):
        raise ValueError("XLSX XML contains disallowed DOCTYPE or ENTITY declarations")
    return ET.fromstring(xml_bytes)


def _parse_shared_strings(xml_bytes: bytes) -> List[str]:
    root = _parse_xml_safe(xml_bytes)
    strings: List[str] = []
    for si in root:
        if _strip_ns(si.tag) != "si":
            continue
        parts: List[str] = []
        for elem in si.iter():
            if _strip_ns(elem.tag) == "t" and elem.text:
                parts.append(elem.text)
        strings.append("".join(parts))
    return strings


def _parse_date_style_indices(styles_bytes: Optional[bytes]) -> set:
    if not styles_bytes:
        return set()
    try:
        root = _parse_xml_safe(styles_bytes)
    except (ET.ParseError, ValueError):
        return set()

    custom_date_numfmts = set()
    date_style_xf_indices = set()
    builtin_date_ids = {14, 15, 16, 17, 22}

    numfmts_el = None
    cellxfs_el = None
    for child in root:
        tag = _strip_ns(child.tag)
        if tag == "numFmts":
            numfmts_el = child
        elif tag == "cellXfs":
            cellxfs_el = child

    if numfmts_el is not None:
        for nf in numfmts_el:
            fmt_id = nf.attrib.get("numFmtId")
            fmt_code = (nf.attrib.get("formatCode") or "").lower()
            if fmt_id and any(tok in fmt_code for tok in ("yy", "dd", "mm")) and "$" not in fmt_code:
                try:
                    custom_date_numfmts.add(int(fmt_id))
                except ValueError:
                    pass

    if cellxfs_el is not None:
        for idx, xf in enumerate(cellxfs_el):
            raw_id = xf.attrib.get("numFmtId")
            if raw_id:
                try:
                    nid = int(raw_id)
                    if nid in builtin_date_ids or nid in custom_date_numfmts:
                        date_style_xf_indices.add(idx)
                except ValueError:
                    pass

    return date_style_xf_indices


def _format_excel_serial_date(raw_val: str) -> Optional[str]:
    try:
        serial = float(raw_val)
    except ValueError:
        return None
    if 1 <= serial <= 80_000:
        dt = _EXCEL_EPOCH + timedelta(days=int(serial))
        return dt.strftime("%Y-%m-%d")
    return None


def _resolve_worksheet_paths(zf: zipfile.ZipFile) -> List[str]:
    names = [n for n in zf.namelist() if n.startswith("xl/worksheets/sheet") and n.endswith(".xml")]
    names.sort(key=lambda n: (len(n), n))
    return names


def extract_xlsx_rows(content: bytes, sheet_index: int = 0) -> Tuple[List[List[str]], Dict[str, int]]:
    """
    Safely parses an .xlsx file into a 2D list of string cells without external libraries.
    """
    if len(content) > MAX_XLSX_FILE_BYTES:
        raise ValueError("XLSX file exceeds 10 MiB size limit")

    budget = [MAX_XLSX_UNCOMPRESSED_BYTES]
    with zipfile.ZipFile(io.BytesIO(content), "r") as zf:
        if len(zf.infolist()) > MAX_XLSX_ENTRIES:
            raise ValueError("XLSX archive exceeds maximum zip entry count")
        sheet_paths = _resolve_worksheet_paths(zf)
        if not sheet_paths:
            raise ValueError("XLSX workbook contains no worksheets")

        target_sheet = sheet_paths[min(max(0, sheet_index), len(sheet_paths) - 1)]

        shared_strings: List[str] = []
        if "xl/sharedStrings.xml" in zf.namelist():
            ss_bytes = _read_zip_member_bounded(zf, "xl/sharedStrings.xml", budget)
            shared_strings = _parse_shared_strings(ss_bytes)

        date_styles: set = set()
        if "xl/styles.xml" in zf.namelist():
            st_bytes = _read_zip_member_bounded(zf, "xl/styles.xml", budget)
            date_styles = _parse_date_style_indices(st_bytes)

        sheet_bytes = _read_zip_member_bounded(zf, target_sheet, budget)
        root = _parse_xml_safe(sheet_bytes)

    rows_out: List[List[str]] = []
    sheet_data = None
    for child in root:
        if _strip_ns(child.tag) == "sheetData":
            sheet_data = child
            break
    if sheet_data is None:
        return [], {"rows_parsed": 0, "sheet_count": len(sheet_paths)}

    for row_el in sheet_data:
        if _strip_ns(row_el.tag) != "row":
            continue
        if len(rows_out) >= MAX_XLSX_ROWS:
            break

        row_cells: Dict[int, str] = {}
        max_col = -1
        for cell_el in row_el:
            if _strip_ns(cell_el.tag) != "c":
                continue
            ref = cell_el.attrib.get("r", "")
            m_ref = _CELL_REF_RE.match(ref)
            col_idx = _col_letters_to_index(m_ref.group(1)) if m_ref else (max_col + 1)
            max_col = max(max_col, col_idx)

            cell_type = cell_el.attrib.get("t", "")
            style_idx_raw = cell_el.attrib.get("s")
            is_date_style = False
            if style_idx_raw is not None:
                try:
                    is_date_style = int(style_idx_raw) in date_styles
                except ValueError:
                    pass

            val_str = ""
            v_text: Optional[str] = None
            inline_text: List[str] = []
            for c_child in cell_el:
                ctag = _strip_ns(c_child.tag)
                if ctag == "v" and c_child.text is not None:
                    v_text = c_child.text
                elif ctag == "is":
                    for sub in c_child.iter():
                        if _strip_ns(sub.tag) == "t" and sub.text:
                            inline_text.append(sub.text)

            if cell_type == "s" and v_text is not None:
                try:
                    s_idx = int(v_text)
                    val_str = shared_strings[s_idx] if 0 <= s_idx < len(shared_strings) else ""
                except ValueError:
                    val_str = v_text
            elif cell_type == "inlineStr":
                val_str = "".join(inline_text)
            elif cell_type == "b" and v_text is not None:
                val_str = "TRUE" if v_text == "1" else "FALSE"
            elif v_text is not None:
                if is_date_style and cell_type in ("", "n"):
                    formatted_dt = _format_excel_serial_date(v_text)
                    val_str = formatted_dt if formatted_dt is not None else v_text
                else:
                    val_str = v_text

            row_cells[col_idx] = _sanitize_csv_cell(val_str.strip())

        if max_col >= 0:
            row_list = [row_cells.get(c, "") for c in range(max_col + 1)]
            if any(cell != "" for cell in row_list):
                rows_out.append(row_list)

    return rows_out, {"rows_parsed": len(rows_out), "sheet_count": len(sheet_paths)}


def convert_xlsx_to_csv_bytes(content: bytes, sheet_index: int = 0) -> Tuple[bytes, Dict[str, int]]:
    """Converts an .xlsx file's primary worksheet into UTF-8 CSV bytes."""
    rows, meta = extract_xlsx_rows(content, sheet_index=sheet_index)
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    for r in rows:
        writer.writerow(r)
    return buf.getvalue().encode("utf-8"), meta
