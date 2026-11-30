"""Feature: Sơ đồ kho - các khu, ô chứa, mức lấp đầy và luồng hàng (xe, đơn, cách ly)."""
from datetime import date

from flask import Blueprint, g, jsonify

from ..core import shelf_pct, zone_status
from ..db import day, db, rows, today
from ..roles import can

bp = Blueprint("layout", __name__)


def flow_of(con, role):
    """Luồng hàng quanh kho; mỗi phần chỉ có khi role có quyền xem (không có quyền thì bỏ hẳn key)."""
    f = {}
    if can(role, "po.view"):
        f["inbound"] = rows(con, """SELECT o.po_no, p.sku, o.qty, o.eta FROM pos o JOIN products p ON p.id=o.product_id
                                    WHERE o.status='pending' AND o.eta<=? ORDER BY o.eta, o.id""", (day(),))
    if can(role, "so.view"):
        so = """SELECT s.so_no, s.customer, p.sku, s.qty, s.due{} FROM sos s JOIN products p ON p.id=s.product_id
                WHERE s.status=? ORDER BY s.due, s.so_no"""
        f["topick"] = rows(con, so.format(""), ("new",))
        f["staged"] = rows(con, so.format(""), ("picked",))
        f["shipping"] = [{k: r[k] for k in ("so_no", "customer", "sku", "qty", "plate")}
                         for r in rows(con, so.format(", s.plate"), ("shipping",))]
        f["fleet"] = rows(con, """SELECT v.plate, v.driver, v.kind,
                                  EXISTS(SELECT 1 FROM sos s WHERE s.plate=v.plate AND s.status='shipping') AS busy
                                  FROM vehicles v ORDER BY v.plate""")
        for v in f["fleet"]:
            v["busy"] = bool(v["busy"])
    q = {"expired": rows(con, """SELECT b.batch_no, p.sku, b.zone, b.bin, b.qty, b.exp
                                 FROM batches b JOIN products p ON p.id=b.product_id
                                 WHERE b.exp<? AND b.qty>0 ORDER BY b.exp""", (day(),))}
    if can(role, "po.view"):
        q["dmg"] = rows(con, """SELECT o.po_no, p.sku, o.dmg FROM pos o JOIN products p ON p.id=o.product_id
                                WHERE o.status='received' AND o.dmg>0 ORDER BY o.po_no""")
    f["quarantine"] = q
    return f


@bp.get("/api/layout")
def api_layout():
    """Thông tin từng khu kho: kích thước kệ, sức chứa đã dùng, chi tiết hàng hóa từng ô kệ và luồng hàng theo quyền."""
    con = db()
    zs = zone_status(con)   # mỗi khu có sẵn bins (số ô), used, pct
    so_by_batch = {}
    if can(g.user["role"], "so.view"):
        for r in rows(con, """SELECT k.batch_id, s.so_no, s.customer, k.qty FROM picks k
                              JOIN sos s ON s.id=k.so_id WHERE k.released=0 AND s.status='picked'"""):
            so_by_batch.setdefault(r["batch_id"], []).append({
                "so_no": r["so_no"], "customer": r["customer"], "qty": r["qty"],
            })

    td = today()
    for z in zs:
        items = rows(
            con,
            """SELECT b.id AS batch_id, b.bin, b.batch_no, b.exp, b.qty, b.reserved, b.q_status, b.locked, b.received_at,
                      p.id AS product_id, p.sku, p.name, p.cat, COALESCE(p.unit, 'thùng') AS unit, p.pack,
                      p.barcode, p.supplier, COALESCE(p.price, 0) AS price, COALESCE(p.abc, 'B') AS abc,
                      COALESCE(p.weight_kg, 10.0) AS weight_kg, p.dims, COALESCE(p.fragile, 0) AS fragile,
                      COALESCE(p.shelf, 180) AS shelf_days, p.tmin, p.tmax
               FROM batches b JOIN products p ON p.id=b.product_id
               WHERE b.zone=? AND b.qty>0 ORDER BY b.bin""",
            (z["code"],),
        )
        for it in items:
            try:
                it["left_days"] = (date.fromisoformat(it["exp"]) - td).days
            except ValueError:
                it["left_days"] = 0
            it["shelf_pct"] = shelf_pct(it["exp"], it["shelf_days"])
            if can(g.user["role"], "so.view"):
                it["held_sos"] = so_by_batch.get(it["batch_id"], [])
        z["items"] = items
    flow = flow_of(con, g.user["role"])
    con.close()
    return jsonify(zones=zs, today=day(), near=day(30), flow=flow)
