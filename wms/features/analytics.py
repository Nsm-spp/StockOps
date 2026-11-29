"""Feature: Phân tích - KPI và báo cáo tổng hợp."""
from flask import Blueprint, jsonify, request

from ..core import get_kpis, zone_status
from ..db import db, rows

bp = Blueprint("analytics", __name__)


@bp.get("/api/analytics")
def api_ana():
    """Số liệu trang Phân tích: KPI, giá trị tồn theo nhóm hàng, tồn theo SKU,
    số đơn theo trạng thái và % lấp đầy từng khu."""
    con = db()
    from_day = request.args.get("from")
    to_day = request.args.get("to")
    date_filter = ""
    date_args = ()
    if from_day and to_day:
        # SO/PO không có created_at; dùng ngày giao/ETA làm mốc báo cáo.
        date_filter = " WHERE s.due BETWEEN ? AND ?"
        date_args = (from_day, to_day)
    out = {
        "kpi": get_kpis(con),
        "by_cat": rows(con, """SELECT p.cat AS name, SUM(b.qty*p.price) AS val FROM batches b
                               JOIN products p ON p.id=b.product_id GROUP BY p.cat ORDER BY val DESC"""),
        "by_sku": rows(con, """SELECT p.sku || ' ' || p.name AS name, COALESCE(SUM(b.qty),0) AS val FROM products p
                               LEFT JOIN batches b ON b.product_id=p.id GROUP BY p.id ORDER BY val DESC"""),
        "by_status": rows(con, f"SELECT s.status AS name, COUNT(*) AS val FROM sos s{date_filter} GROUP BY s.status", date_args),
        "by_zone": [{"name": z["name"], "val": z["pct"]} for z in zone_status(con)],
    }
    con.close()
    return jsonify(out)
