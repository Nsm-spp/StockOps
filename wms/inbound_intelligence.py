"""Phân tích inbound bằng các luật xác định, không ghi dữ liệu nghiệp vụ."""
from datetime import date

from .db import as_day, today

PRIORITY = {"critical": 0, "high": 1, "medium": 2, "low": 3}
ACTION_STEP = {"verify_asn": "cv1", "verify_expiry": "cv1", "verify_eta": "cv1",
               "verify_quantity": "cv1", "schedule_dock": "cv2", "review_receiving": "cv4",
               "verify_workflow": "cv1"}
VALID_ACTIONS = set(ACTION_STEP)


def validate_recommendation(con, user, rec):
    """Chấp nhận recommendation chỉ khi khớp finding hiện tại và policy cố định."""
    from .roles import can

    required = {"entity_type", "entity_id", "priority", "category", "title", "reason", "evidence",
                "suggested_action", "target_page", "target_step"}
    if not isinstance(rec, dict) or not required <= rec.keys():
        return False, "Thiếu trường recommendation bắt buộc"
    if not user or not can(user["role"], "po.view"):
        return False, "Không có quyền xem PO"
    if (rec["entity_type"] != "purchase_order" or not isinstance(rec["entity_id"], str)
            or not rec["entity_id"] or len(rec["entity_id"]) > 32
            or not isinstance(rec["priority"], str) or rec["priority"] not in PRIORITY):
        return False, "Entity hoặc priority không hợp lệ"
    if (not isinstance(rec["suggested_action"], str) or rec["suggested_action"] not in VALID_ACTIONS
            or not isinstance(rec["category"], str) or rec["category"] not in {
                "asn_no", "asn_exp", "eta", "qty", "recv", "dock", "plan_status"}):
        return False, "Category hoặc action không được hỗ trợ"
    if (not isinstance(rec["target_page"], str) or rec["target_page"] != "/#/inb"
            or not isinstance(rec["target_step"], str)
            or rec["target_step"] != ACTION_STEP[rec["suggested_action"]]):
        return False, "Target page/step không khớp action"
    if not all(isinstance(rec[k], str) and 0 < len(rec[k]) <= 500 for k in ("title", "reason")):
        return False, "Title/reason không hợp lệ"
    if not isinstance(rec["evidence"], dict):
        return False, "Evidence phải là object"
    po = con.execute("SELECT o.*,p.sku,p.name,p.unit,p.supplier,p.storage,p.shelf FROM pos o JOIN products p ON p.id=o.product_id WHERE o.po_no=?",
                     (rec["entity_id"],)).fetchone()
    if po is None:
        return False, "PO không tồn tại"
    matches = [f for f in analyze_pos([dict(po)])["findings"]
               if f["field"] == rec["category"] and f["suggested_action"] == rec["suggested_action"]]
    expected = next((f for f in matches if f["severity"] == rec["priority"]), None)
    if expected is None or expected["evidence"] != rec["evidence"]:
        return False, "Evidence hoặc priority không khớp dữ liệu/rules hiện tại"
    return True, ""


def analyze_pos(items, as_of=None):
    """Tạo thống kê và findings có bằng chứng từ danh sách PO đã được caller phân quyền."""
    as_of = as_of or today()
    stats = {"total": len(items), "by_status": {}, "missing_asn": 0, "missing_expiry": 0,
             "invalid": 0, "quantity_mismatch": 0, "unscheduled_dock": 0,
             "expiry_before_eta": 0, "stalled": 0}
    findings = []
    cancelled_statuses = {"cancelled", "canceled", "void"}

    def add(po, field, actual, condition, result, severity, message, action):
        findings.append({"entity_type": "purchase_order", "entity_id": po.get("po_no"),
                         "field": field, "actual": actual, "condition": condition,
                         "result": result, "severity": severity,
                         "evidence": {"po_id": po.get("id"), "po_no": po.get("po_no"),
                                      "field": field, "actual": actual, "condition": condition},
                         "message": message, "suggested_action": action})

    for po in items:
        status = po.get("status") or "unknown"
        stats["by_status"][status] = stats["by_status"].get(status, 0) + 1
        recv = po.get("recv")
        # Chỉ trạng thái đã nhận mới có số thực nhận cần đối chiếu. PO bị từ chối,
        # hủy hoặc không có số nhận thực tế không được coi là nhận thiếu.
        if status == "received" and recv is not None and int(recv or 0) != int(po.get("qty") or 0):
            stats["quantity_mismatch"] += 1
            add(po, "recv", recv, f"Số nhận bằng số đặt ({po.get('qty')})", "warning", "medium",
                "Số lượng nhận khác số lượng đặt", "review_receiving")
        if status in cancelled_statuses or status != "pending":
            continue
        if not po.get("asn_no"):
            stats["missing_asn"] += 1
            add(po, "asn_no", None, "ASN phải được khai báo trước khi xác nhận PO", "missing", "high",
                "PO chưa có mã ASN", "verify_asn")
        if not po.get("asn_exp"):
            stats["missing_expiry"] += 1
            add(po, "asn_exp", None, "HSD dự kiến cần có trước khi xác nhận chứng từ", "missing", "medium",
                "Chưa có HSD trên ASN", "verify_expiry")
        elif po.get("asn_exp"):
            try:
                exp = date.fromisoformat(as_day(po["asn_exp"], "HSD"))
            except (ValueError, TypeError):
                stats["invalid"] += 1
                add(po, "asn_exp", po.get("asn_exp"), "Ngày ISO YYYY-MM-DD hợp lệ", "invalid", "high",
                    "HSD trên ASN không hợp lệ", "verify_expiry")
            else:
                eta_raw = po.get("eta")
                try:
                    eta = date.fromisoformat(as_day(eta_raw, "ETA"))
                except (ValueError, TypeError):
                    stats["invalid"] += 1
                    add(po, "eta", eta_raw, "Ngày ISO YYYY-MM-DD hợp lệ", "invalid", "medium",
                        "ETA không thể xác minh", "verify_eta")
                else:
                    if exp < eta:
                        stats["expiry_before_eta"] += 1
                        add(po, "asn_exp", po.get("asn_exp"), f"HSD không trước ETA {eta.isoformat()}",
                            "invalid", "critical", "HSD dự kiến trước ngày hàng đến", "verify_expiry")
                    # Chính sách hạn sử dụng tối thiểu chưa được cấu hình nên không đánh giá đạt/không đạt.
        if int(po.get("qty") or 0) <= 0:
            stats["invalid"] += 1
            add(po, "qty", po.get("qty"), "Số lượng PO phải lớn hơn 0", "invalid", "high",
                "Số lượng PO không hợp lệ", "verify_quantity")
        if not po.get("dock") or not po.get("slot_time"):
            stats["unscheduled_dock"] += 1
            add(po, "dock", {"dock": po.get("dock"), "slot_time": po.get("slot_time")},
                "PO pending cần lịch Dock và time slot", "missing", "medium",
                "PO chưa có lịch Dock đầy đủ", "schedule_dock")
        plan = po.get("plan_status") or "unknown"
        if plan == "unknown":
            add(po, "plan_status", plan, "Trạng thái workflow đã biết", "unknown", "low",
                "Không xác định được bước workflow", "verify_workflow")

    findings.sort(key=lambda f: (PRIORITY[f["severity"]], f["entity_id"] or ""))
    return {"stats": stats, "findings": findings, "generated_at": as_of.isoformat(),
            "policy_unknown": ["minimum_expiry_shelf_life", "abnormal_quantity_threshold", "stalled_duration"]}
