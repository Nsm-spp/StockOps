"""Feature: Computer Vision - nhận diện mã SKU từ ảnh nhãn/thùng hàng qua LLM Vision.

Luồng: giao diện chụp webcam hoặc tải ảnh (đã nén JPEG) -> POST /api/vision/scan
-> wms/ai/llm.py (model vision) trích xuất JSON (sku, barcode, tên, lô, HSD)
-> đối chiếu bảng products, batches, pos trong wms.db -> trả kết quả.
"""
import base64
import json
import re

from flask import Blueprint, jsonify

from ..ai.llm import LLMError, cfg, chat, ready
from ..db import bad, body, db, rows, text

bp = Blueprint("vision", __name__)

_IMG_RE = re.compile(r"^data:image/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$", re.IGNORECASE)
_MAX_IMG_BYTES = 2 * 1024 * 1024   # tối đa 2MB sau giải mã

PROMPT = """Bạn là hệ thống OCR & Computer Vision cho kho hàng StockOps.
Hãy đọc ảnh nhãn, thùng hàng hoặc sản phẩm và trích xuất thông tin dưới dạng DUY NHẤT 1 đối tượng JSON hợp lệ (không giải thích thêm):
{
  "sku": "mã SKU dạng SKU-xxx nếu thấy, không có thì null",
  "barcode": "dãy số mã vạch (vd EAN-13) nếu đọc rõ, không có thì null",
  "product_name": "tên sản phẩm / thương hiệu đọc được trên nhãn hoặc bao bì, không có thì null",
  "batch_no": "số lô (Batch/Lot) nếu có, không có thì null",
  "exp": "hạn sử dụng dạng YYYY-MM-DD nếu có, không có thì null",
  "po_no": "mã đơn mua PO (vd PO-2026-089) nếu thấy trên phiếu nhập, không có thì null",
  "qty": "số lượng (số nguyên) nếu thấy trên phiếu nhập, không có thì null",
  "confidence": "high | medium | low",
  "raw_text": "các dòng chữ chính đọc được trên ảnh"
}"""


def _parse_json(raw):
    """Tách và parse JSON từ phản hồi của LLM (bỏ markdown fence nếu có)."""
    s = (raw or "").strip()
    if s.startswith("```"):
        s = re.sub(r"^```(?:json)?\s*", "", s)
        s = re.sub(r"\s*```$", "", s)
    try:
        data = json.loads(s)
        return data if isinstance(data, dict) else None
    except ValueError:
        m = re.search(r"\{[\s\S]*\}", s)
        if not m:
            return None
        try:
            data = json.loads(m.group(0))
            return data if isinstance(data, dict) else None
        except ValueError:
            return None


def _clean_extracted(d):
    """Chuẩn hóa các trường OCR trả về từ LLM."""
    def opt(k):
        v = d.get(k)
        s = text(v) if v is not None else ""
        return s or None

    conf = (opt("confidence") or "low").lower()
    if conf not in ("high", "medium", "low"):
        conf = "low"
    raw_qty = d.get("qty")
    try:
        qty = int(raw_qty) if raw_qty is not None and str(raw_qty).strip().isdigit() else None
    except ValueError:
        qty = None
    return {
        "sku": opt("sku"),
        "barcode": opt("barcode"),
        "product_name": opt("product_name"),
        "batch_no": opt("batch_no"),
        "exp": opt("exp"),
        "po_no": opt("po_no"),
        "qty": qty,
        "confidence": conf,
        "raw_text": opt("raw_text"),
    }


def _match_product(con, ext):
    """Đối chiếu kết quả OCR với danh mục products trong DB.

    Trả về (match_type, product_dict_or_None, candidates_list).
    """
    base_sql = """SELECT p.*, COALESCE(SUM(b.qty), 0) AS stock
                  FROM products p LEFT JOIN batches b ON b.product_id = p.id"""

    if ext["sku"]:
        hit = rows(con, base_sql + " WHERE UPPER(p.sku) = UPPER(?) GROUP BY p.id", (ext["sku"],))
        if hit:
            return "sku", hit[0], []

    if ext["barcode"]:
        hit = rows(con, base_sql + " WHERE p.barcode = ? GROUP BY p.id", (ext["barcode"],))
        if hit:
            return "barcode", hit[0], []

    # Tìm theo từ khóa trong product_name hoặc raw_text
    q = ext["product_name"] or ext["raw_text"] or ""
    tokens = [w.lower() for w in re.split(r"[\s,;:/\-()]+", q) if len(w) >= 2]
    if not tokens:
        return "none", None, []

    all_p = rows(con, base_sql + " GROUP BY p.id ORDER BY p.sku")
    scored = []
    for p in all_p:
        hay = f"{p['sku']} {p['name']} {p.get('cat') or ''} {p.get('supplier') or ''}".lower()
        score = sum(1 for t in tokens if t in hay)
        if score > 0:
            scored.append((score, p))
    scored.sort(key=lambda x: (-x[0], x[1]["sku"]))
    cands = [p for _, p in scored[:5]]
    if not cands:
        return "none", None, []
    # Nếu ứng viên đầu khớp >= 2 từ và vượt trội thì chọn luôn làm gợi ý chính
    if len(cands) == 1 or (scored[0][0] >= 2 and scored[0][0] > scored[1][0]):
        return "name", cands[0], cands[1:]
    return "candidates", None, cands


@bp.get("/api/vision/status")
def api_vision_status():
    """Cho giao diện biết Vision đã sẵn sàng chưa và đang dùng model nào."""
    return jsonify(ready=ready(), model=cfg()["vision_model"])


@bp.post("/api/vision/scan")
def api_vision_scan():
    """Nhận ảnh base64 Data URL, gọi LLM Vision trích xuất nhãn SKU và đối chiếu DB."""
    d = body()
    img = d.get("image")
    if not isinstance(img, str) or not img.strip():
        return bad("Thiếu dữ liệu ảnh")
    m = _IMG_RE.match(img.strip())
    if not m:
        return bad("Định dạng ảnh không hợp lệ (chỉ hỗ trợ JPEG, PNG, WebP base64)")
    try:
        raw_bytes = base64.b64decode(m.group(2), validate=True)
    except ValueError:
        return bad("Dữ liệu ảnh base64 bị hỏng")
    if len(raw_bytes) > _MAX_IMG_BYTES:
        return bad("Ảnh quá lớn (tối đa 2MB)")

    c = cfg()
    msgs = [{
        "role": "user",
        "content": [
            {"type": "text", "text": PROMPT},
            {"type": "image_url", "image_url": {"url": f"data:image/{m.group(1).lower()};base64,{m.group(2).strip()}"}},
        ],
    }]
    try:
        r = chat(msgs, temp=0.1, max_out=500, model=c["vision_model"])
        reply, model = r["text"], r["model"]
    except LLMError as e:
        return bad(str(e), 502)

    parsed = _parse_json(reply)
    if not parsed:
        return bad("Model không trả về JSON hợp lệ để nhận diện SKU", 502)

    ext = _clean_extracted(parsed)
    con = db()
    try:
        match_type, prod, cands = _match_product(con, ext)
        batches, pos = [], []
        if prod:
            batches = rows(con, """SELECT id, batch_no, exp, qty, reserved, zone, bin
                                   FROM batches WHERE product_id=? AND qty>0 ORDER BY exp ASC""", (prod["id"],))
            pos = rows(con, """SELECT id, po_no, qty, eta FROM pos
                               WHERE product_id=? AND status='pending' ORDER BY eta ASC""", (prod["id"],))
    finally:
        con.close()

    return jsonify(
        ok=True,
        model=model,
        extracted=ext,
        match_type=match_type,
        product=prod,
        candidates=cands,
        batches=batches,
        pending_pos=pos,
    )
