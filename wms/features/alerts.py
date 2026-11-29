"""Feature: Cảnh báo đang mở cho thông báo nổi và thanh bên (chỉ admin, lưu kho; quyền ở wms/roles.py).
Luật sinh cảnh báo nằm ở core.get_alerts(); giao diện hỏi lại mỗi 5 giây (static/js/alerts.js)."""
from flask import Blueprint, jsonify

from ..core import get_alerts, settle_now
from ..db import db

bp = Blueprint("alerts", __name__)


@bp.get("/api/alerts")
def api_alerts():
    """Mọi cảnh báo đang mở, mức cao trước: [{key, kind, level, msg}]."""
    settle_now()   # cảm biến im quá lâu: đưa về giá trị ổn định trước khi xét cảnh báo
    con = db()
    try:
        return jsonify(alerts=get_alerts(con))
    finally:
        con.close()
