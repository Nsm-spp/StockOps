"""Feature: Lưu trữ & Kiểm soát tồn kho (Nhóm 2: CV1–CV5) — Slotting, Dự báo/ROP, Kiểm kê RCA, Điều chuyển 2 đầu, SLOB."""
import csv
import io
import re

from flask import Blueprint, Response, jsonify, request

from ..core import (actor, approve_count, approve_purchase_request, approve_slob_decision, audit, bulk_set_quality,
                    create_purchase_request, create_slob_decision, do_adjust, do_putaway, end_transfer,
                    list_po_discrepancies, list_purchase_requests, list_slob_decisions, open_count,
                    resolve_po_discrepancy, run, set_quality, shelf_pct, start_transfer, update_sku_policy)
from ..db import as_int, bad, body, db, day, rows, text
from ..storage_ai import (capacity_and_reslot, cycle_count_risk, demand_and_replenishment,
                          picking_route_suggest, rca_analyze, rca_candidates, slob_analysis, slotting_recommend)

bp = Blueprint("inventory", __name__)


@bp.get("/api/inventory")
def api_inv():
    """Danh sách lô còn hàng (gồm cả lô mới tiếp nhận đang chờ Nhóm 2 bố trí kệ), giao dịch, điều chuyển và kiểm kê."""
    con = db()
    out = rows(
        con,
        """SELECT b.*, p.sku, p.name, p.cat, p.unit, p.storage, COALESCE(p.shelf, 180) AS shelf_days, p.price,
                  p.weight_kg, p.fragile, p.fefo, p.tmin, p.tmax, COALESCE(p.vol, 0.04) AS vol_m3,
                  (SELECT t.note FROM txs t WHERE t.batch_id=b.id AND t.kind='IN' ORDER BY t.id LIMIT 1) AS in_note
           FROM batches b JOIN products p ON p.id=b.product_id
           WHERE b.qty>0 ORDER BY CASE WHEN b.zone IS NULL THEN 0 ELSE 1 END, b.exp""",
    )
    for b in out:
        b["shelf_pct"] = shelf_pct(b["exp"], b["shelf_days"])
        m_po = re.search(r"(PO-\d+)", b.get("in_note") or "")
        b["po_no"] = m_po.group(1) if m_po else None
        if b["zone"] is None or b["bin"] is None:
            try:
                rec = slotting_recommend(con, b["product_id"], b["qty"], b["exp"], {"top_n": 3})
                b["top_slot"] = rec["suggestions"][0] if rec.get("suggestions") else None
            except ValueError:
                b["top_slot"] = None
    tx_view = request.args.get("tx_view", "recent")
    tx_limit = "" if tx_view == "history" else "LIMIT 20"
    txs = rows(
        con,
        f"""SELECT t.*, p.sku FROM txs t JOIN products p ON p.id=t.product_id
           ORDER BY t.id DESC {tx_limit}""",
    )
    zs = rows(con, "SELECT * FROM zones ORDER BY code")
    trs = rows(con, "SELECT * FROM transfers ORDER BY id DESC LIMIT 20")
    cnts = rows(con, "SELECT * FROM cycle_counts ORDER BY id DESC LIMIT 20")
    prs = list_purchase_requests(con)
    slob_decs = list_slob_decisions(con)
    po_discs = list_po_discrepancies(con)
    routes = picking_route_suggest(con)
    con.close()
    return jsonify(batches=out, txs=txs, zones=zs, transfers=trs, counts=cnts, purchase_requests=prs,
                   slob_decisions=slob_decs, po_discrepancies=po_discs, routes=routes, today=day(), near=day(30))


@bp.get("/api/storage/intel")
def api_storage_intel():
    """Tổng hợp phân tích cho Nhóm 2, nhận bộ tham số tinh chỉnh công thức từ nhân viên Lưu kho (query params)."""
    cfg = dict(request.args)
    con = db()
    try:
        cap = capacity_and_reslot(con, cfg)
        dem = demand_and_replenishment(con, cfg)
        risk = cycle_count_risk(con, cfg)
        slob = slob_analysis(con, cfg)
    finally:
        con.close()
    return jsonify(capacity=cap, demand=dem, risks=risk, slob=slob)


@bp.post("/api/storage/slot-suggest")
def api_slot_suggest():
    """CV1: Đề xuất vị trí kệ tối ưu theo công thức Nhóm 2 (ABC + COI + Golden Zone + FEFO + Tải trọng), nhận tham số tinh chỉnh."""
    d = body()
    try:
        pid, qty = as_int(d.get("product_id") or 0, "Sản phẩm"), as_int(d.get("qty") or 0, "Số lượng")
    except ValueError as e:
        return bad(str(e))
    if pid <= 0 or qty <= 0:
        return bad("Cần chọn sản phẩm và số lượng > 0")
    params = d.get("params") if isinstance(d.get("params"), dict) else d
    con = db()
    try:
        res = slotting_recommend(con, pid, qty, text(d.get("exp")), params)
    except ValueError as e:
        return bad(str(e))
    finally:
        con.close()
    return jsonify(res)


@bp.post("/api/storage/batches/<int:bid>/putaway")
def api_batch_putaway(bid):
    """Nhóm 2 (Lưu kho) xác nhận bố trí lô hàng đang treo (bàn giao từ Nhóm 1) vào ô kệ đã chọn/tinh chỉnh."""
    d = body()
    loc = text(d.get("loc")).upper()
    m = re.fullmatch(r"([A-Z0-9]+)-(\d{1,3})", loc)
    if loc and not m:
        return bad("Ô kệ phải dạng KHU-SỐ, vd DRY-07")
    if m:
        zone, b = m.group(1), int(m.group(2))
    else:
        zone = text(d.get("zone")).upper() or None
        try:
            b = as_int(d.get("bin"), "Số ô kệ") if d.get("bin") not in (None, "") else None
        except ValueError as e:
            return bad(str(e))
    return run(do_putaway, bid, zone, b, text(d.get("note")))


@bp.post("/api/storage/discrepancies/<int:did>/resolve")
def api_discrepancy_resolve(did):
    """Nhóm 2 (Lưu kho) thẩm định bảng đối chiếu lệch PO và ra quyết định (accept_actual | accept_quarantine | reject_all)."""
    d = body()
    dec = text(d.get("decision"))
    if not dec:
        return bad("Hãy chọn quyết định xử lý đối chiếu lệch (chấp nhận thực tế / cách ly QC / từ chối)")
    final_qty = None
    if d.get("final_qty") not in (None, ""):
        try:
            final_qty = as_int(d.get("final_qty"), "Số lượng chốt nhận")
        except ValueError as e:
            return bad(str(e))
    return run(resolve_po_discrepancy, did, dec, final_qty, text(d.get("note")))


# ---------- CV2: Lập & Phê duyệt Phiếu Yêu cầu Đặt hàng gửi Bộ phận Mua hàng (Kho không tự lên đơn PO) ----------
@bp.get("/api/storage/purchase-requests")
def api_pr_list():
    """Danh sách Phiếu Yêu cầu Đặt hàng (YCMH) đã lập để chuyển giao Bộ phận Mua hàng."""
    con = db()
    try:
        items = list_purchase_requests(con)
    finally:
        con.close()
    return jsonify(items=items)


@bp.post("/api/storage/purchase-requests")
def api_pr_create():
    """Nhóm 2 (Lưu kho) lập Phiếu Yêu cầu Đặt hàng gửi Bộ phận Mua hàng (hỗ trợ 1 mã hoặc gộp nhiều mã thiếu theo ROP)."""
    d = body()
    raw_items = d.get("items")
    if raw_items is None and ("product_id" in d or "qty" in d):
        try:
            pid, qty = as_int(d.get("product_id"), "Sản phẩm"), as_int(d.get("qty") or 0, "Số lượng")
        except ValueError as e:
            return bad(str(e))
        raw_items = [{"product_id": pid, "qty": qty, "item_note": text(d.get("item_note"))}]
    if not isinstance(raw_items, list) or not raw_items:
        return bad("Cần chọn ít nhất 1 mặt hàng và nhập số lượng đề xuất mua > 0")
    return run(create_purchase_request, raw_items, text(d.get("needed_date")),
               text(d.get("priority")) or "auto", text(d.get("reason")), text(d.get("note")))


@bp.post("/api/storage/purchase-requests/<int:rid>/approve")
def api_pr_approve(rid):
    """Quản lý kho phê duyệt (hoặc từ chối với action=reject) Phiếu Yêu cầu Đặt hàng để in chuyển Bộ phận Mua hàng."""
    d = body()
    act = text(d.get("action")) or "approve"
    if act not in ("approve", "reject"):
        return bad("Thao tác phê duyệt không hợp lệ (approve / reject)")
    return run(approve_purchase_request, rid, act == "reject", text(d.get("note")))


@bp.post("/api/inventory/<int:bid>/adjust")
def api_adjust(bid):
    """Điều chỉnh tồn (kiểm kê lệch, hàng vỡ, hủy lô). delta âm = giảm."""
    d = body()   # body hỏng -> {} -> báo lỗi 400 thay vì lỗi 500
    try:
        delta = as_int(d.get("delta"), "Số điều chỉnh")
    except ValueError:
        return bad("Số điều chỉnh không hợp lệ")
    return run(do_adjust, bid, delta, text(d.get("note")) or "Điều chỉnh tồn")   # luật nằm ở core.do_adjust


@bp.post("/api/inventory/<int:bid>/quality")
def api_batch_quality(bid):
    """CV4: Đổi trạng thái chất lượng lô (ok | hold | quarantine) khi sự cố nhiệt độ hoặc cần QC (core.set_quality)."""
    d = body()
    return run(set_quality, bid, text(d.get("q_status")), text(d.get("note")))


@bp.post("/api/inventory/bulk-quality")
def api_bulk_quality():
    """CV4: Nhóm 2 tích chọn danh sách lô cụ thể để chuyển trạng thái QC (ok | hold | quarantine)."""
    d = body()
    return run(bulk_set_quality, d.get("batch_ids"), text(d.get("q_status")), text(d.get("note")))


@bp.post("/api/storage/products/<int:pid>/policy")
def api_sku_policy(pid):
    """CV2 & CV5: Nhóm 2 quyết định điều chỉnh định mức Tồn an toàn (SS), Lead time và ngưỡng ngày FEFO của SKU."""
    d = body()
    if "safety" not in d:
        return bad("Cần nhập định mức tồn an toàn (SS)")
    try:
        safety = as_int(d.get("safety"), "Tồn an toàn")
        lead = as_int(d.get("lead_days") if d.get("lead_days") not in (None, "") else 2, "Thời gian cung ứng")
        fefo = as_int(d.get("fefo_days") if d.get("fefo_days") not in (None, "") else 45, "Ngưỡng ngày FEFO")
    except ValueError as e:
        return bad(str(e))
    return run(update_sku_policy, pid, safety, lead, fefo, text(d.get("note")))


# ---------- CV4: Điều chuyển vị trí / khu xác nhận 2 đầu (luật ở core.start_transfer, end_transfer) ----------
@bp.post("/api/storage/transfers")
def api_transfer_create():
    """Tạo lệnh điều chuyển (bước 1: xác nhận xuất nguồn -> trạng thái 'in_transit')."""
    d = body()
    try:
        bid, to_bin = as_int(d.get("batch_id") or 0, "Lô hàng"), as_int(d.get("to_bin") or 0, "Ô đích")
    except ValueError as e:
        return bad(str(e))
    to_zone = text(d.get("to_zone")).upper()
    if bid <= 0 or to_bin <= 0 or not to_zone:
        return bad("Cần chọn lô hàng, khu đích và số ô đích")
    return run(start_transfer, bid, to_zone, to_bin, text(d.get("note")))


@bp.post("/api/storage/transfers/<int:tid>/confirm")
def api_transfer_confirm(tid):
    """Bước 2 điều chuyển: xác nhận nhập đích (hoặc hủy lệnh với action=cancel) -> cập nhật vị trí & mở khóa lô."""
    return run(end_transfer, tid, text(body().get("action")) == "cancel")


# ---------- CV3: Kiểm kê ABC Risk-based, Recount & RCA do Nhóm 2 ra quyết định ----------
@bp.post("/api/storage/counts")
def api_count_create():
    """Mở đợt kiểm kê cho 1 lô (cut-off và tạm khóa lô, xem core.open_count)."""
    d = body()
    try:
        bid = as_int(d.get("batch_id") or 0, "Mã lô")
    except ValueError as e:
        return bad(str(e))
    if bid <= 0:
        return bad("Cần chọn lô để mở đợt kiểm kê")
    return run(open_count, bid, text(d.get("note")))


@bp.post("/api/storage/counts/batch-open")
def api_count_batch_open():
    """Nhóm 2 chủ động chọn nhiều lô ưu tiên để mở kế hoạch kiểm kê cùng lúc."""
    d = body()
    raw_ids = d.get("batch_ids")
    if not isinstance(raw_ids, list) or not raw_ids:
        return bad("Hãy tích chọn ít nhất 1 lô hàng để mở đợt kiểm kê")
    clean_ids = []
    for raw in raw_ids:
        try:
            bid = as_int(raw, "Mã lô")
        except ValueError as e:
            return bad(str(e))
        if bid > 0 and bid not in clean_ids:
            clean_ids.append(bid)
    if not clean_ids:
        return bad("Danh sách lô kiểm kê không hợp lệ")
    note = text(d.get("note")) or "Kiểm kê theo danh sách Nhóm 2 chọn"

    def work(con):
        for bid in clean_ids:
            open_count(con, bid, note)
        return {"opened": len(clean_ids)}

    return run(work)


@bp.post("/api/storage/counts/<int:cid>/rca-preview")
def api_count_rca_preview(cid):
    """Gợi ý các giả thuyết RCA và kiểm tra dung sai theo số đếm nháp để Nhóm 2 tham khảo trước khi chốt kết luận."""
    try:
        q_phy = as_int(body().get("q_physical"), "Số lượng đếm thực tế")
    except ValueError as e:
        return bad(str(e))
    if q_phy < 0:
        return bad("Số lượng thực tế không được âm")
    con = db()
    try:
        c = con.execute("SELECT * FROM cycle_counts WHERE id=?", (cid,)).fetchone()
        if not c:
            return bad("Không tìm thấy đợt kiểm kê")
        b = con.execute("SELECT b.*, p.price, p.fragile FROM batches b JOIN products p ON p.id=b.product_id WHERE b.id=?",
                        (c["batch_id"],)).fetchone()
        if not b:
            return bad("Không tìm thấy lô tương ứng")
        var = q_phy - c["q_system"]
        val_diff = var * b["price"]
        cands, lvl, tol_ok = rca_candidates(con, b, var, val_diff)
        rec_dec = "close_match" if var == 0 else ("recount" if (c["status"] == "open" and not tol_ok) else "submit_approve")
    finally:
        con.close()
    return jsonify(q_system=c["q_system"], q_physical=q_phy, variance=var, val_diff=val_diff,
                   candidates=cands, approval_level=lvl, tol_ok=tol_ok, recommended_decision=rec_dec)


@bp.post("/api/storage/counts/<int:cid>/submit")
def api_count_submit(cid):
    """Nhóm 2 nhập số lượng đếm thực tế, xác nhận nguyên nhân gốc rễ (confirmed_rca) và tự ra quyết định bước kế tiếp
    (recount: yêu cầu đếm lại | submit_approve: chốt biên bản trình Quản lý duyệt | close_match: khớp số đóng kiểm kê)."""
    d = body()
    try:
        q_phy = as_int(d.get("q_physical"), "Số lượng đếm thực tế")
    except ValueError as e:
        return bad(str(e))
    if q_phy < 0:
        return bad("Số lượng thực tế không được âm")
    decision = text(d.get("decision"))
    if decision not in ("", "auto", "recount", "submit_approve", "close_match"):
        return bad("Quyết định xử lý kiểm kê không hợp lệ")
    confirmed_rca = text(d.get("confirmed_rca"))
    extra_note = text(d.get("note"))

    def work(con):
        c = con.execute("SELECT * FROM cycle_counts WHERE id=?", (cid,)).fetchone()
        if not c or c["status"] not in ("open", "recount"):
            raise ValueError("Đợt kiểm kê không ở trạng thái chờ nhập số đếm")
        b = con.execute("SELECT b.*, p.price, p.fragile FROM batches b JOIN products p ON p.id=b.product_id WHERE b.id=?", (c["batch_id"],)).fetchone()
        if not b:
            raise ValueError("Không tìm thấy lô tương ứng")
        var = q_phy - c["q_system"]
        val_diff = var * b["price"]
        sys_rca, lvl = rca_analyze(con, b, var, val_diff)
        final_rca = confirmed_rca or sys_rca
        if extra_note and confirmed_rca:
            final_rca = f"{confirmed_rca} ({extra_note})"
        tol_ok = var == 0 or (abs(var) <= 1 and abs(val_diff) < 500000)

        if decision == "close_match":
            if var != 0:
                raise ValueError("Số đếm đang lệch tồn hệ thống — hãy chọn 'Đếm lại' hoặc 'Trình Quản lý kho phê duyệt'")
            new_st = "approved"
            con.execute("UPDATE batches SET locked=0 WHERE id=?", (c["batch_id"],))
        elif decision == "recount":
            new_st = "recount"
        elif decision == "submit_approve":
            if var == 0:
                new_st = "approved"
                con.execute("UPDATE batches SET locked=0 WHERE id=?", (c["batch_id"],))
            else:
                new_st = "pending_approve"
        else:
            if c["status"] == "open" and not tol_ok:
                new_st = "recount"
            elif var == 0:
                new_st = "approved"
                con.execute("UPDATE batches SET locked=0 WHERE id=?", (c["batch_id"],))
            else:
                new_st = "pending_approve"

        con.execute(
            """UPDATE cycle_counts SET q_physical=?, variance=?, val_diff=?, status=?, rca_hint=?, approval_level=?,
               confirmed_rca=?, worker_decision=?, counted_by=?, note=COALESCE(NULLIF(?,''), note)
               WHERE id=?""",
            (q_phy, var, val_diff, new_st, final_rca, lvl, confirmed_rca or None,
             decision or "auto", actor()[0], extra_note, cid),
        )
        audit(con, "storage", "Nhập số đếm & Quyết định RCA kiểm kê", c["batch_no"],
              f"Thực tế {q_phy} vs Hệ thống {c['q_system']} (lệch {var:+d}) → {new_st}. Kết luận Nhóm 2: {final_rca}")

    return run(work)


# ---------- CV5: Quyết định xử lý SLOB / Cận hạn & Phiếu Hủy Hàng (Mẫu số 03 - HH) ----------
@bp.post("/api/storage/slob-decisions")
def api_slob_decision_create():
    """Nhóm 2 ra quyết định xử lý lô sắp hết hạn / hàng chậm bán (Lập Phiếu Hủy Hàng Mẫu 03-HH, Đẩy xả FEFO, Dời kệ mặt trước)."""
    d = body()
    for k, lb in (("batch_id", "Mã lô"), ("product_id", "Sản phẩm"), ("qty", "Số lượng"),
                  ("discount_pct", "Mức chiết khấu"), ("to_bin", "Số ô đích")):
        if d.get(k) not in (None, ""):
            try:
                as_int(d.get(k), lb)
            except ValueError as e:
                return bad(str(e))
    return run(create_slob_decision, d)


@bp.post("/api/storage/slob-decisions/<int:did>/approve")
def api_slob_decision_approve(did):
    """Quản lý kho phê duyệt (hoặc từ chối với action=reject) Phiếu Đề nghị Hủy hàng (Mẫu số 03 - HH)."""
    d = body()
    act = text(d.get("action")) or "approve"
    if act not in ("approve", "reject"):
        return bad("Thao tác phê duyệt không hợp lệ (approve / reject)")
    return run(approve_slob_decision, did, act == "reject", text(d.get("note")))


@bp.post("/api/storage/counts/<int:cid>/approve")
def api_count_approve(cid):
    """Duyệt (hoặc từ chối với action=reject) điều chỉnh tồn sau kiểm kê, mở khóa vị trí và ghi sổ."""
    return run(approve_count, cid, text(body().get("action")) == "reject")


@bp.get("/api/export/inventory.csv")
def api_export():
    """Xuất tồn kho ra file CSV (mở được bằng Excel)."""
    con = db()
    f = io.StringIO()
    w = csv.writer(f)
    w.writerow(["SKU", "Tên", "Số lô", "Hạn dùng", "Vị trí", "Trạng thái QC", "Thực có", "Đã giữ", "Khả dụng"])
    for b in rows(con, "SELECT b.*, p.sku, p.name FROM batches b JOIN products p ON p.id=b.product_id WHERE b.qty>0 ORDER BY p.sku, b.exp"):
        loc_str = f"{b['zone']}-{b['bin']:02d}" if b["zone"] and b["bin"] else "Chờ xếp kệ"
        w.writerow([b["sku"], b["name"], b["batch_no"], b["exp"], loc_str,
                    b["q_status"], b["qty"], b["reserved"], b["qty"] - b["reserved"]])
    con.close()
    return Response("\ufeff" + f.getvalue(), mimetype="text/csv",
                    headers={"Content-Disposition": "attachment; filename=ton-kho.csv"})
