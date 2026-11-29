"""Feature: Lưu trữ & Kiểm soát tồn kho (Nhóm 2: CV1–CV5) — Slotting, Dự báo/ROP, Kiểm kê RCA, Điều chuyển 2 đầu, SLOB."""
import csv
import io

from flask import Blueprint, Response, jsonify, request

from ..core import (approve_count, audit, do_adjust, end_transfer, open_count, run, set_quality, shelf_pct,
                    start_transfer)
from ..db import as_int, bad, body, db, day, rows, text
from ..storage_ai import (capacity_and_reslot, cycle_count_risk, demand_and_replenishment,
                          picking_route_suggest, rca_analyze, slob_analysis, slotting_recommend)

bp = Blueprint("inventory", __name__)


@bp.get("/api/inventory")
def api_inv():
    """Danh sách lô còn hàng (kèm % HSD, trạng thái QC, khóa kiểm kê), giao dịch, điều chuyển và đợt kiểm kê."""
    con = db()
    out = rows(
        con,
        """SELECT b.*, p.sku, p.name, p.storage, COALESCE(p.shelf, 180) AS shelf_days, p.price
           FROM batches b JOIN products p ON p.id=b.product_id
           WHERE b.qty>0 ORDER BY b.exp""",
    )
    for b in out:
        b["shelf_pct"] = shelf_pct(b["exp"], b["shelf_days"])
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
    routes = picking_route_suggest(con)
    con.close()
    return jsonify(batches=out, txs=txs, zones=zs, transfers=trs, counts=cnts, routes=routes, today=day(), near=day(30))


@bp.get("/api/storage/intel")
def api_storage_intel():
    """Tổng hợp phân tích tự động cho Storage & Inventory: Sức chứa/Re-slotting (CV1), Dự báo/ROP (CV2), Rủi ro kiểm kê (CV3), SLOB (CV5)."""
    con = db()
    try:
        cap = capacity_and_reslot(con)
        dem = demand_and_replenishment(con)
        risk = cycle_count_risk(con)
        slob = slob_analysis(con)
    finally:
        con.close()
    return jsonify(capacity=cap, demand=dem, risks=risk, slob=slob)


@bp.post("/api/storage/slot-suggest")
def api_slot_suggest():
    """CV1: Đề xuất Top 3 vị trí kệ tối ưu theo ràng buộc cứng + ABC + COI + Golden Zone + FEFO."""
    d = body()
    try:
        pid, qty = as_int(d.get("product_id") or 0, "Sản phẩm"), as_int(d.get("qty") or 0, "Số lượng")
    except ValueError as e:
        return bad(str(e))
    if pid <= 0 or qty <= 0:
        return bad("Cần chọn sản phẩm và số lượng > 0")
    con = db()
    try:
        res = slotting_recommend(con, pid, qty, text(d.get("exp")))
    except ValueError as e:
        return bad(str(e))
    finally:
        con.close()
    return jsonify(res)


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


# ---------- CV3: Kiểm kê ABC Risk-based, Recount & RCA ----------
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


@bp.post("/api/storage/counts/<int:cid>/submit")
def api_count_submit(cid):
    """Nhập số lượng đếm thực tế -> tính lệch, dung sai, yêu cầu đếm lại nếu lệch vượt ngưỡng, chạy luật RCA.
    Chỉ ghi vào cycle_counts; tồn chỉ đổi khi duyệt (core.approve_count)."""
    try:
        q_phy = as_int(body().get("q_physical"), "Số lượng đếm thực tế")
    except ValueError as e:
        return bad(str(e))
    if q_phy < 0:
        return bad("Số lượng thực tế không được âm")

    def work(con):
        c = con.execute("SELECT * FROM cycle_counts WHERE id=?", (cid,)).fetchone()
        if not c or c["status"] not in ("open", "recount"):
            raise ValueError("Đợt kiểm kê không ở trạng thái chờ nhập số đếm")
        b = con.execute("SELECT b.*, p.price, p.fragile FROM batches b JOIN products p ON p.id=b.product_id WHERE b.id=?", (c["batch_id"],)).fetchone()
        if not b:
            raise ValueError("Không tìm thấy lô tương ứng")
        var = q_phy - c["q_system"]
        val_diff = var * b["price"]
        rca, lvl = rca_analyze(con, b, var, val_diff)
        # Dung sai: lệch <= 1 thùng và < 500k hoặc khớp 0 -> không cần đếm lại
        tol_ok = var == 0 or (abs(var) <= 1 and abs(val_diff) < 500000)
        if c["status"] == "open" and not tol_ok:
            new_st = "recount"
        elif var == 0:
            new_st = "approved"
            con.execute("UPDATE batches SET locked=0 WHERE id=?", (c["batch_id"],))
        else:
            new_st = "pending_approve"
        con.execute(
            """UPDATE cycle_counts SET q_physical=?, variance=?, val_diff=?, status=?, rca_hint=?, approval_level=?
               WHERE id=?""",
            (q_phy, var, val_diff, new_st, rca, lvl, cid),
        )
        audit(con, "storage", "Nhập kết quả kiểm kê", c["batch_no"],
              f"Thực tế {q_phy} vs Hệ thống {c['q_system']} (lệch {var:+d}) → {new_st}. RCA: {rca}")

    return run(work)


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
        w.writerow([b["sku"], b["name"], b["batch_no"], b["exp"], f"{b['zone']}-{b['bin']:02d}",
                    b["q_status"], b["qty"], b["reserved"], b["qty"] - b["reserved"]])
    con.close()
    return Response("\ufeff" + f.getvalue(), mimetype="text/csv",
                    headers={"Content-Disposition": "attachment; filename=ton-kho.csv"})
