"""Feature: Soạn hàng & Đóng gói (Picking & Packing CV1–CV5)."""
from datetime import datetime
from flask import Blueprint, jsonify, request

from ..core import (complete_packing, create_pick_list, create_so, do_cancel, do_pick, do_unpick,
                    report_picking_issue, run, scan_pick_stop, verify_pack_item)
from ..db import as_int, bad, body, day, db, rows, text
from ..storage_ai import bin_coords, picking_route_suggest

bp = Blueprint("picking", __name__)


def _pick_lists_data(con):
    """Lấy danh sách Pick List kèm từng chặng lấy hàng sắp xếp theo lộ trình S-Shape."""
    pls = rows(con, "SELECT * FROM pick_lists ORDER BY id DESC LIMIT 30")
    zs = {z["code"]: z for z in rows(con, "SELECT * FROM zones")}
    zone_order = {"DRY": 1, "COS": 2, "CHL": 3, "FRZ": 4}
    for pl in pls:
        stops_raw = rows(
            con,
            """SELECT k.id AS pick_id, k.so_id, k.qty, k.picked_qty, k.verified_qty, k.issue_reason,
                      s.so_no, s.customer, s.tote_code, p.sku, p.name, COALESCE(p.barcode, '') AS barcode,
                      p.storage, p.weight_kg, p.fragile, b.id AS batch_id, b.batch_no, b.exp, b.zone, b.bin
               FROM picks k
               JOIN sos s ON s.id=k.so_id
               JOIN products p ON p.id=s.product_id
               JOIN batches b ON b.id=k.batch_id
               WHERE s.pick_list_id=? AND k.released=0""",
            (pl["id"],),
        )
        stops = []
        for r in stops_raw:
            z = zs.get(r["zone"])
            rack_ch, bay, lvl = bin_coords(r["bin"], z) if z else ("A", r["bin"], 1)
            stops.append({
                **r,
                "loc": f"{r['zone']}-{r['bin']:02d}",
                "bin_code": f"Z01-A{ord(rack_ch) - 64:02d}-R{bay:02d}-S{lvl:02d}-B{r['bin']:02d}",
                "spot": f"Dãy {rack_ch} · Ô {bay} · Tầng {lvl}",
                "phase": "Chặng lạnh (lấy cuối)" if r["zone"] in ("CHL", "FRZ") else "Chặng khô (lấy trước)",
                "_ord": (zone_order.get(r["zone"], 9), 1 if r["fragile"] else 0, -r["weight_kg"],
                         ord(rack_ch), bay if (ord(rack_ch) % 2 == 1) else -bay),
            })
        stops.sort(key=lambda x: x["_ord"])
        for idx, s in enumerate(stops, 1):
            s["step"] = idx
            del s["_ord"]
        pl["stops"] = stops
    return pls


def _sla_metrics(con):
    """CV5: Tính toán bảng đếm ngược Cut-off, Order Cycle Time, Accuracy Rate và năng suất."""
    sos_all = rows(con, "SELECT * FROM sos WHERE status != 'cancelled'")
    cutoffs = []
    for slot in ("12:00", "16:00", "20:00"):
        sub = [o for o in sos_all if (o.get("cutoff_slot") or "16:00") == slot]
        cutoffs.append({
            "slot": slot,
            "waiting_pick": sum(1 for o in sub if o["status"] == "new"),
            "picking": sum(1 for o in sub if o["status"] == "picked" and o.get("pack_status") == "picking"),
            "packing": sum(1 for o in sub if o["status"] == "picked" and o.get("pack_status") in ("waiting_pack", "packing")),
            "done": sum(1 for o in sub if o.get("pack_status") == "packed" or o["status"] in ("shipping", "delivered")),
            "issue": sum(1 for o in sub if o.get("pack_status") == "issue"),
        })

    cycles = []
    for o in sos_all:
        if o.get("pick_started_at") and o.get("packed_at"):
            try:
                t0 = datetime.fromisoformat(o["pick_started_at"])
                t1 = datetime.fromisoformat(o["packed_at"])
                cycles.append(max(1.0, (t1 - t0).total_seconds() / 60.0))
            except ValueError:
                pass
    avg_cycle = round(sum(cycles) / len(cycles), 1) if cycles else 0.0

    packed_or_picked = [o for o in sos_all if o["status"] in ("picked", "shipping", "delivered")]
    issue_so_ids = {r["so_id"] for r in rows(con, "SELECT DISTINCT so_id FROM picking_issues WHERE so_id IS NOT NULL")}
    acc = round((1 - sum(1 for o in packed_or_picked if o["id"] in issue_so_ids) / len(packed_or_picked)) * 100, 1) if packed_or_picked else 100.0

    pls = rows(con, "SELECT assignee, status FROM pick_lists")
    staff_map = {}
    for pl in pls:
        st = staff_map.setdefault(pl["assignee"], {"name": pl["assignee"], "lists": 0, "done_lists": 0})
        st["lists"] += 1
        if pl["status"] == "completed":
            st["done_lists"] += 1

    return {
        "cutoffs": cutoffs,
        "avg_cycle_min": avg_cycle,
        "accuracy_rate": acc,
        "staff": list(staff_map.values()),
    }


@bp.get("/api/orders")
def api_orders():
    """Danh sách đơn bán (ưu tiên Hỏa tốc trước) kèm Pick List, vật tư đóng gói, sự cố và SLA."""
    con = db()
    view = request.args.get("view", "active")
    status_sql = "" if view == "history" else "WHERE s.status IN ('new', 'picked', 'shipping')"
    out = rows(
        con,
        f"""SELECT s.*, p.sku, p.name, p.unit, p.pack, p.storage, COALESCE(p.barcode, '') AS barcode,
                  COALESCE(p.shelf, 180) AS shelf_days, p.price, p.weight_kg, p.fragile
           FROM sos s JOIN products p ON p.id=s.product_id {status_sql}
           ORDER BY CASE s.status WHEN 'new' THEN 0 WHEN 'picked' THEN 1 ELSE 2 END,
                    CASE s.priority WHEN 'express' THEN 0 WHEN 'same_day' THEN 1 ELSE 2 END,
                    s.id DESC""",
    )
    for o in out:
        o["picks"] = rows(
            con,
            """SELECT k.id AS pick_id, k.qty, k.picked_qty, k.verified_qty, k.issue_reason,
                      b.id AS batch_id, b.batch_no, b.exp, b.zone, b.bin
               FROM picks k JOIN batches b ON b.id=k.batch_id
               WHERE k.so_id=? AND k.released=0""",
            (o["id"],),
        )
    vs = rows(con, "SELECT * FROM vehicles")
    custs = rows(con, "SELECT * FROM customers ORDER BY name")
    routes = picking_route_suggest(con)
    pls = _pick_lists_data(con)
    pickers = rows(con, "SELECT username, name, role FROM users WHERE role IN ('picking', 'admin') ORDER BY name")
    mats = rows(con, "SELECT * FROM pack_materials ORDER BY id")
    issues = rows(con, """SELECT i.*, s.so_no FROM picking_issues i LEFT JOIN sos s ON s.id=i.so_id
                          ORDER BY i.id DESC LIMIT 30""")
    sla = _sla_metrics(con)
    con.close()
    return jsonify(
        orders=out, vehicles=vs, customers=custs, routes=routes,
        pick_lists=pls, pickers=pickers, pack_materials=mats, issues=issues, sla=sla,
    )


@bp.get("/api/picking/sla")
def api_picking_sla():
    """CV5: Endpoint riêng để làm mới số liệu SLA & hiệu suất Picking/Packing."""
    con = db()
    sla = _sla_metrics(con)
    con.close()
    return jsonify(sla)


@bp.post("/api/orders")
def api_order_add():
    """Tạo đơn bán mới, tự đánh số SO-xxx; hạn giao mặc định là ngày mai."""
    d = body()
    try:
        pid, qty = as_int(d.get("product_id"), "Sản phẩm"), as_int(d.get("qty") or 0, "Số lượng")
        pct = as_int(d.get("min_shelf_pct"), "% hạn dùng tối thiểu") if d.get("min_shelf_pct") not in (None, "") else None
    except ValueError as e:
        return bad(str(e))
    opt = {"channel": text(d.get("channel")), "min_shelf_pct": pct, "route_zone": text(d.get("route_zone")),
           "priority": text(d.get("priority")), "cutoff_slot": text(d.get("cutoff_slot")),
           "strict": bool(d.get("strict_stock"))}
    return run(lambda con: {"so_no": create_so(con, pid, qty, text(d.get("customer")), text(d.get("due")) or day(1), opt)})


@bp.post("/api/orders/<int:so_id>/pick")
def api_pick(so_id):
    """Soạn hàng cho 1 đơn theo FEFO (xem core.do_pick)."""
    return run(do_pick, so_id)


@bp.post("/api/orders/<int:so_id>/unpick")
def api_unpick(so_id):
    """Soạn lại: trả hàng đơn đang giữ, đơn về 'Mới' để soạn FEFO lần nữa (xem core.do_unpick)."""
    return run(do_unpick, so_id)


@bp.post("/api/orders/<int:so_id>/cancel")
def api_cancel(so_id):
    """Hủy đơn chưa xuất kho, trả hàng đang giữ về lô (xem core.do_cancel)."""
    return run(do_cancel, so_id)


@bp.post("/api/picking/lists")
def api_pick_list_create():
    """CV1: Tạo Pick List (Single/Batch/Zone) từ nhiều đơn hàng và gán Picker."""
    d = body()
    return run(create_pick_list, d.get("so_ids") or [], text(d.get("method")) or "batch",
               text(d.get("assignee")), text(d.get("zone_filter")))


@bp.post("/api/picking/lists/<int:pl_id>/scan-stop")
def api_pick_scan_stop(pl_id):
    """CV2: Quét xác nhận Bin Barcode + SKU Barcode tại kệ."""
    d = body()
    try:
        pick_id = as_int(d.get("pick_id"), "Chặng lấy hàng")
        qty = as_int(d.get("qty") or 0, "Số lượng thực lấy")
    except ValueError as e:
        return bad(str(e))
    return run(scan_pick_stop, pl_id, pick_id, text(d.get("bin_code")), text(d.get("sku_code")), qty)


@bp.post("/api/picking/lists/<int:pl_id>/report-issue")
def api_pick_report_issue(pl_id):
    """CV2: Báo sự cố tại kệ (hết hàng/hư hỏng/sai vị trí) và điều hướng kệ dự phòng."""
    d = body()
    try:
        pick_id = as_int(d.get("pick_id"), "Dòng lấy hàng")
        actual = as_int(d.get("actual_qty") if d.get("actual_qty") is not None else 0, "Số lượng thực tế", low=0)
    except ValueError as e:
        return bad(str(e))
    return run(report_picking_issue, pl_id, pick_id, text(d.get("reason")), actual)


@bp.post("/api/packing/orders/<int:so_id>/verify")
def api_pack_verify(so_id):
    """CV3: Scan-to-Verify từng món tại Bàn đóng gói hoặc Báo lỗi QC."""
    d = body()
    qc_fail = bool(d.get("qc_fail"))
    try:
        qty = 0 if qc_fail else as_int(d.get("qty") or 1, "Số lượng quét")
    except ValueError as e:
        return bad(str(e))
    return run(verify_pack_item, so_id, text(d.get("sku_code")), qty, qc_fail, text(d.get("note")))


@bp.post("/api/packing/orders/<int:so_id>/complete")
def api_pack_complete(so_id):
    """CV4: Chọn vật tư, nhập cân nặng, quét lại vận đơn và chốt Hoàn tất đóng gói."""
    d = body()
    try:
        w = float(d.get("weight_kg") or 0)
    except (TypeError, ValueError):
        return bad("Trọng lượng phải là số hợp lệ")
    return run(complete_packing, so_id, text(d.get("material_code")), w, text(d.get("tracking_code")))
