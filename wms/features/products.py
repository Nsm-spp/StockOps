"""Feature: SKU Master - danh mục sản phẩm."""
import sqlite3

from flask import Blueprint, jsonify

from ..db import as_int, bad, body, db, lock, rows, text

bp = Blueprint("products", __name__)


@bp.get("/api/products")
def api_products():
    """Danh sách sản phẩm kèm tổng tồn thực có, sắp theo mã SKU."""
    con = db()
    out = rows(con, """SELECT p.*, COALESCE(SUM(b.qty),0) AS stock FROM products p
                       LEFT JOIN batches b ON b.product_id=p.id GROUP BY p.id ORDER BY p.sku""")
    con.close()
    return jsonify(out)


@bp.post("/api/products")
def api_product_add():
    """Thêm sản phẩm mới; kiểm tra mã SKU, tên, loại kho và chặn trùng SKU."""
    d = body()   # body hỏng -> {} -> báo lỗi 400 thay vì lỗi 500
    sku, name = text(d.get("sku")), text(d.get("name"))
    if not sku or not name:
        return bad("Cần nhập mã SKU và tên sản phẩm")
    if d.get("storage") not in ("dry", "chilled", "frozen", "cosmetics"):
        return bad("Loại kho không hợp lệ")
    try:
        price, safety = as_int(d.get("price") or 0, "Giá vốn"), as_int(d.get("safety") or 0, "Tồn an toàn")
    except ValueError as e:
        return bad(str(e))
    con = db()
    try:
        with con:
            lock(con)
            con.execute("INSERT INTO products (sku,name,cat,unit,storage,price,safety,supplier,barcode) VALUES (?,?,?,?,?,?,?,?,?)",
                        (sku, name, text(d.get("cat")), "thùng", d["storage"], price, safety, text(d.get("supplier")), text(d.get("barcode")) or None))
    except sqlite3.IntegrityError:
        return bad("Mã SKU đã tồn tại")
    finally:
        con.close()
    return jsonify(ok=True)


@bp.delete("/api/products/<int:pid>")
def api_product_del(pid):
    """Xóa sản phẩm; từ chối nếu sản phẩm còn lô hàng, PO hoặc đơn bán."""
    con = db()
    try:
        with con:
            lock(con)   # kiểm và xóa trong cùng 1 transaction: không ai kịp tạo PO/đơn cho SKU ở giữa
            used = sum(con.execute(f"SELECT COUNT(*) FROM {t} WHERE product_id=?", (pid,)).fetchone()[0]
                       for t in ("batches", "pos", "sos", "purchase_request_items", "slob_decisions",
                                 "slob_decision_items", "po_discrepancies", "return_voucher_items"))
            if used:
                raise ValueError("Không xóa được: sản phẩm đang có tồn kho hoặc đơn hàng")
            con.execute("DELETE FROM products WHERE id=?", (pid,))
    except ValueError as e:
        return bad(str(e))
    finally:
        con.close()
    return jsonify(ok=True)
