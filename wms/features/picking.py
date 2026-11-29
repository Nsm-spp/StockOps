"""Feature: Soạn hàng - đơn bán, phân loại kênh khách hàng, FEFO và lộ trình lấy hàng."""
from flask import Blueprint, jsonify

from ..core import create_so, do_cancel, do_pick, do_unpick, run
from ..db import as_int, bad, body, db, day, rows, text
from ..storage_ai import picking_route_suggest

bp = Blueprint("picking", __name__)


@bp.get("/api/orders")
def api_orders():
    """Danh sách đơn bán kèm các lô đã chọn cho từng đơn, đội xe, danh mục khách hàng và lộ trình lấy hàng."""
    con = db()
    out = rows(
        con,
        """SELECT s.*, p.sku, p.name, p.storage, COALESCE(p.shelf, 180) AS shelf_days, p.price
           FROM sos s JOIN products p ON p.id=s.product_id ORDER BY s.id DESC""",
    )
    for o in out:
        o["picks"] = rows(con, """SELECT k.qty, b.batch_no, b.exp, b.zone, b.bin FROM picks k
                                  JOIN batches b ON b.id=k.batch_id WHERE k.so_id=? AND k.released=0""", (o["id"],))
    vs = rows(con, "SELECT * FROM vehicles")
    custs = rows(con, "SELECT * FROM customers ORDER BY name")
    routes = picking_route_suggest(con)
    con.close()
    return jsonify(orders=out, vehicles=vs, customers=custs, routes=routes)


@bp.post("/api/orders")
def api_order_add():
    """Tạo đơn bán mới, tự đánh số SO-xxx; hạn giao mặc định là ngày mai."""
    d = body()   # body hỏng -> {} -> báo lỗi 400 thay vì lỗi 500
    try:
        pid, qty = as_int(d.get("product_id"), "Sản phẩm"), as_int(d.get("qty") or 0, "Số lượng")
        pct = as_int(d.get("min_shelf_pct"), "% hạn dùng tối thiểu") if d.get("min_shelf_pct") not in (None, "") else None
    except ValueError as e:
        return bad(str(e))
    opt = {"channel": text(d.get("channel")), "min_shelf_pct": pct, "route_zone": text(d.get("route_zone")),
           "strict": bool(d.get("strict_stock"))}
    # run() khóa trước khi đếm số SO, nên 2 đơn tạo cùng lúc không trùng số; luật nằm ở core.create_so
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
