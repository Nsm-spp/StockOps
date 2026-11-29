"""Feature: Phối hợp liên phòng ban: chat nội bộ giữa các user/role và nhật ký thao tác (Audit Trail).

Ai đọc được gì:
- Nhật ký: chỉ các module role đó có quyền xem (roles.audit_mods), giống trang web tương ứng.
- Tin nhắn: admin đọc mọi kênh; role khác đọc kênh "all", kênh của role mình và tin chính mình gửi.
"""
from flask import Blueprint, g, jsonify, request

from ..core import now_iso, run
from ..db import bad, body, db, rows, text
from ..roles import ROLES, audit_mods

bp = Blueprint("collab", __name__)

CHANNELS = {
    "all": "Toàn kho",
    "inbound": "Nhập kho",
    "storage": "Lưu kho",
    "picking": "Soạn hàng",
    "shipping": "Xuất kho",
    "admin": "Quản lý",
}
MAX_MSG = 600   # ký tự mỗi tin


@bp.get("/api/collab/audit")
def api_audit():
    """Nhật ký thao tác các module role này được xem; lọc thêm theo role, module và từ khóa."""
    mods = audit_mods(g.user["role"])
    role, mod = text(request.args.get("role")), text(request.args.get("module"))
    q = text(request.args.get("q")).lower()
    if mod:
        mods = [m for m in mods if m == mod]
    if not mods:
        return jsonify(items=[], roles=ROLES)
    sql, args = f"SELECT * FROM audit_logs WHERE module IN ({','.join('?' * len(mods))})", list(mods)
    if role:
        sql += " AND role=?"
        args.append(role)
    con = db()
    try:
        items = rows(con, sql + " ORDER BY id DESC LIMIT 120", args)
    finally:
        con.close()
    if q:
        items = [x for x in items if q in f"{x['ref_no']} {x['action']} {x['detail']} {x['user_name']}".lower()]
    return jsonify(items=items, roles=ROLES)


@bp.get("/api/collab/messages")
def api_team_messages():
    """Tin nhắn nội bộ theo kênh (giao diện hỏi lại mỗi 3–5 giây)."""
    u = g.user
    ch = text(request.args.get("channel")) or "all"
    sql, args = "SELECT * FROM team_messages WHERE 1=1", []
    if u["role"] != "admin":   # role khác admin: kênh chung, kênh của mình, tin mình gửi
        sql += " AND (channel IN ('all', ?) OR sender_user=?)"
        args += [u["role"], u["username"]]
    if ch != "all":
        sql += " AND channel IN ('all', ?)"
        args.append(ch)
    con = db()
    try:
        msgs = rows(con, sql + " ORDER BY id DESC LIMIT 80", args)
    finally:
        con.close()
    msgs.reverse()
    return jsonify(messages=msgs, channels=CHANNELS, roles=ROLES)


def send(con, u, ch, ref, msg):
    """Ghi 1 tin nhắn nội bộ."""
    con.execute("""INSERT INTO team_messages (ts, sender_user, sender_name, sender_role, channel, ref_no, body)
                   VALUES (?,?,?,?,?,?,?)""", (now_iso(), u["username"], u["name"], u["role"], ch, ref, msg))


@bp.post("/api/collab/messages")
def api_team_send():
    """Gửi 1 tin nhắn cho phòng ban khác hoặc toàn kho. Body: {body, channel?, ref_no?}."""
    d = body()
    msg, ch, ref = text(d.get("body")), text(d.get("channel")) or "all", text(d.get("ref_no"))[:32]
    if not msg:
        return bad("Nội dung tin nhắn đang trống")
    if len(msg) > MAX_MSG:
        return bad(f"Tin nhắn quá dài (tối đa {MAX_MSG} ký tự)")
    return run(send, g.user, ch if ch in CHANNELS else "all", ref, msg)
