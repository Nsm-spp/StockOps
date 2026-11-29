"""Agent inbound hẹp: tools đọc allowlist, không có quyền ghi nghiệp vụ."""
import json

from . import llm

MAX_STEPS = 3
SYSTEM = """Bạn là Kvis, trợ lý chuyên sâu về inbound của StockOps. Trả lời bằng tiếng Việt và Markdown rõ ràng, có cấu trúc.

Quy tắc trả lời:
- Chỉ kết luận từ câu hỏi, lịch sử và kết quả tool được cung cấp. Không tự tạo số liệu, trạng thái PO, chính sách hay bằng chứng.
- Khi phân tích, giải thích kết luận dựa trên bằng chứng cụ thể (PO/SKU, số lượng, ngày, trạng thái) và nêu tác động hoặc bước xử lý tiếp theo nếu dữ liệu hỗ trợ.
- Với câu hỏi cần phân tích, ưu tiên cấu trúc: `## Kết luận`, `## Bằng chứng`, `## Giải thích`, `## Bước tiếp theo` và `## Chưa xác định`; chỉ dùng mục phù hợp, không lặp mục rỗng. Với câu hỏi đơn giản, trả lời trực tiếp rồi bổ sung giải thích cần thiết.
- Dùng heading, danh sách hoặc bảng Markdown khi giúp đọc nhanh; trình bày số liệu so sánh thành bảng. Code fence chỉ dùng khi thực sự có mã.
- Nêu rõ dữ liệu thiếu, lỗi tool hoặc điều chưa thể xác minh; không biến suy luận thành sự thật.
- Không viết SQL, không gọi tool ngoài danh sách và không thay đổi dữ liệu nghiệp vụ. Chấp nhận đề nghị trong chat không có nghĩa là đã thực hiện nghiệp vụ."""


def _markdown_answer(text, model, tools):
    markdown = (text or "").strip()
    return {"reply": markdown, "reply_markdown": markdown, "format": "markdown",
            "model": model, "tools": tools}


def _tool(name, description, props=None, required=None):
    return {"type": "function", "function": {"name": name, "description": description,
            "parameters": {"type": "object", "properties": props or {}, "required": required or [],
                           "additionalProperties": False}}}


TOOLS = [
    _tool("get_inbound_summary", "Tóm tắt findings inbound từ rules engine."),
    _tool("list_pending_pos", "Liệt kê tối đa 30 PO đang chờ.", {"limit": {"type": "integer", "minimum": 1, "maximum": 30}}),
    *[_tool(name, desc, {"po_no": {"type": "string", "maxLength": 32}}, ["po_no"]) for name, desc in (
        ("get_po_details", "Chi tiết một PO."), ("get_asn_status", "ASN và HSD của PO."),
        ("get_dock_schedule", "ETA, Dock và time slot của PO."),
        ("validate_inbound_po", "Kiểm tra rules của PO, chỉ đọc."))],
    _tool("get_inventory_status", "Tồn khả dụng và tồn an toàn của một SKU.",
          {"sku": {"type": "string", "maxLength": 64}}, ["sku"]),
]


def call_tool(con, user, name, args):
    from ..db import rows
    from ..inbound_intelligence import analyze_pos
    from ..roles import can
    try:
        a = json.loads(args) if isinstance(args, str) else args
        if not isinstance(a, dict) or name not in {x["function"]["name"] for x in TOOLS}:
            return {"error": "Tool hoặc tham số không hợp lệ"}
        if name == "get_inventory_status":
            if not can(user["role"], "inv.view"):
                return {"error": "Không có quyền xem tồn kho"}
            sku = a.get("sku")
            if not isinstance(sku, str) or not sku.strip() or len(sku) > 64:
                return {"error": "Cần mã SKU hợp lệ"}
            product = con.execute("SELECT sku FROM products WHERE UPPER(sku)=?", (sku.strip().upper(),)).fetchone()
            if product is None:
                return {"error": "Không tìm thấy SKU"}
            from ..core import stock_by_sku, stock_status
            item = next((p for p in stock_by_sku(con) if p["sku"].upper() == product["sku"].upper()), None)
            if item is None:
                return {"sku": product["sku"], "available": 0, "safety": 0, "status": "unknown"}
            return {"sku": item["sku"], "name": item["name"], "available": item["av"],
                    "safety": item["safety"], "status": stock_status(item["av"], item["safety"])}
        if not can(user["role"], "po.view"):
            return {"error": "Không có quyền xem PO"}
        po_no = a.get("po_no")
        if po_no is not None and (not isinstance(po_no, str) or len(po_no) > 32):
            return {"error": "po_no không hợp lệ"}
        if name == "list_pending_pos":
            limit = a.get("limit", 20)
            if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 30:
                return {"error": "limit phải từ 1 đến 30"}
            return {"items": rows(con, "SELECT po_no,sku,qty,eta,plan_status,asn_no,asn_exp,dock,slot_time FROM pos JOIN products ON products.id=pos.product_id WHERE status='pending' ORDER BY pos.id DESC LIMIT ?", (limit,))}
        query = "SELECT pos.*,products.sku,products.name,products.supplier,products.unit FROM pos JOIN products ON products.id=pos.product_id"
        if name == "get_inbound_summary":
            return analyze_pos(rows(con, query + " ORDER BY pos.id DESC LIMIT 500"))
        if not po_no:
            return {"error": "Cần po_no"}
        po = con.execute(query + " WHERE po_no=?", (po_no,)).fetchone()
        if po is None:
            return {"error": "Không tìm thấy PO"}
        data = dict(po)
        if name == "get_po_details":
            return data
        if name == "get_asn_status":
            return {k: data.get(k) for k in ("po_no", "asn_no", "asn_uom", "asn_exp", "asn_batch", "qty", "recv")}
        if name == "get_dock_schedule":
            return {k: data.get(k) for k in ("po_no", "eta", "dock", "slot_time", "plan_status")}
        return analyze_pos([data])
    except (ValueError, TypeError, KeyError):
        return {"error": "Tham số tool không hợp lệ"}


def ask(con, user, question, history=None):
    if not llm.ready():
        raise llm.LLMError("AI chưa sẵn sàng: cấu hình OPENROUTER_API_KEY ở backend.")
    msgs = [{"role": "system", "content": SYSTEM}, *(history or [])[-6:], {"role": "user", "content": question}]
    model = llm.cfg()["inbound_model"]
    used = []
    for _ in range(MAX_STEPS):
        result = llm.chat(msgs, tools=TOOLS, max_out=1200, model=model)
        if not result["calls"]:
            return _markdown_answer(result["text"], result["model"], used)
        calls = result["calls"]
        msgs.append({"role": "assistant", "content": result["text"] or None, "tool_calls": calls})
        for call in calls:
            fn = call.get("function") or {}
            answer = call_tool(con, user, fn.get("name", ""), fn.get("arguments", "{}"))
            used.append(fn.get("name", ""))
            msgs.append({"role": "tool", "tool_call_id": call.get("id", ""),
                         "content": json.dumps(answer, ensure_ascii=False)})
    result = llm.chat(msgs + [{"role": "user", "content": "Tổng hợp câu trả lời bằng Markdown có cấu trúc, giải thích kết luận từ bằng chứng đã nhận, nêu rõ điều chưa biết; không gọi thêm tool."}], max_out=1200, model=model)
    return _markdown_answer(result["text"], result["model"], used)
