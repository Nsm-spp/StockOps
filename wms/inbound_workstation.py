"""Transactional state machine for the Inbound Workstation.

PO.plan_status remains the business workflow source of truth.  This module only
stores resumable operator state and never lets a draft or Kvis response mutate a PO.
"""
import json

from .db import lock, now

TASKS = ("cv1", "cv2", "cv3", "cv4")


def _json(value):
    if not isinstance(value, dict):
        raise ValueError("Draft phải là object")
    if len(json.dumps(value, ensure_ascii=False)) > 20000:
        raise ValueError("Draft quá lớn")
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _task_for_po(po):
    if po["status"] in ("received", "rejected"):
        return "cv4"
    return {"draft": "cv1", "validated": "cv2", "scheduled": "cv3",
            "ready_area": "cv4", "arrived": "cv4"}.get(po["plan_status"] or "draft", "cv1")


def _statuses(po):
    if po["status"] == "received":
        return {k: "COMPLETED" for k in TASKS}
    if po["status"] == "rejected":
        return {"cv1": "COMPLETED", "cv2": "COMPLETED", "cv3": "COMPLETED", "cv4": "BLOCKED"}
    rank = {"draft": 0, "validated": 1, "scheduled": 2, "ready_area": 3, "arrived": 4}.get(po["plan_status"] or "draft", 0)
    return {k: ("COMPLETED" if i < rank else "IN_PROGRESS" if i == rank else "PENDING")
            for i, k in enumerate(TASKS)}


def _po(con, po_id):
    po = con.execute("""SELECT o.*, p.sku,p.name,p.cat,p.barcode,p.unit,p.pack,p.dims,p.tmin,p.tmax,p.qc,p.price,
                               p.supplier,p.storage,p.shelf,p.weight_kg,p.fragile
                       FROM pos o JOIN products p ON p.id=o.product_id WHERE o.id=?""", (po_id,)).fetchone()
    if po is None:
        raise LookupError("Không tìm thấy PO")
    return po


def _ensure_tasks(con, session_id, po, timestamp):
    statuses = _statuses(po)
    # PO business state is authoritative. Keep the resumable workstation pointer
    # aligned after a validated/scheduled action so the next task is visible.
    next_task = _task_for_po(po)
    con.execute("""UPDATE inbound_work_sessions SET current_task_id=?,version=version+1,updated_at=?
                   WHERE id=? AND current_task_id!=? AND status!='COMPLETED'""",
                (next_task, timestamp, session_id, next_task))
    if po["status"] in ("received", "rejected"):
        con.execute("UPDATE inbound_work_sessions SET status='COMPLETED',updated_at=? WHERE id=?", (timestamp, session_id))
    for task_id, status in statuses.items():
        con.execute("""INSERT INTO inbound_work_tasks(session_id,task_id,status,updated_at)
                       VALUES(?,?,?,?) ON CONFLICT(session_id,task_id) DO UPDATE SET status=?,updated_at=?""",
                    (session_id, task_id, status, timestamp, status, timestamp))


def _session(con, po_id, user_id):
    return con.execute("SELECT * FROM inbound_work_sessions WHERE po_id=? AND user_id=?", (po_id, user_id)).fetchone()


def _payload(con, session, po):
    tasks = [dict(x) for x in con.execute("SELECT * FROM inbound_work_tasks WHERE session_id=? ORDER BY id", (session["id"],))]
    for t in tasks:
        t["validation"] = json.loads(t.pop("validation_json") or "{}")
    out = dict(session)
    out["draft"] = json.loads(out.pop("draft_json") or "{}")
    out["tasks"] = tasks
    order = dict(po)
    discs = [dict(x) for x in con.execute(
        "SELECT * FROM po_discrepancies WHERE po_id=? ORDER BY CASE WHEN status='pending' THEN 0 ELSE 1 END, id DESC",
        (po["id"],),
    )]
    for d in discs:
        try:
            d["mismatches"] = json.loads(d.get("mismatches_json") or "[]")
        except ValueError:
            d["mismatches"] = []
    order["discrepancies"] = discs
    order["pending_disc"] = next((d for d in discs if d["status"] == "pending"), None)
    order["need_qc"] = 1 if order.get("need_qc") or order.get("qc") else 0
    out["order"] = order
    out["active_task"] = next((t for t in tasks if t["task_id"] == session["current_task_id"]), None)
    return out


def switch(con, user_id, to_po_id, from_po_id=None, current_task_id=None, draft=None, expected_version=None):
    """Atomically save current state, pause it, and activate/resume the target PO."""
    if current_task_id and current_task_id not in TASKS:
        raise ValueError("current_task_id không hợp lệ")
    timestamp = now().isoformat(timespec="seconds")
    lock(con)
    target = _po(con, to_po_id)
    if from_po_id and from_po_id != to_po_id:
        source = _session(con, from_po_id, user_id)
        if source:
            if expected_version is not None and source["version"] != expected_version:
                raise RuntimeError("Session đã thay đổi bởi thao tác khác; hãy tải lại trước khi chuyển PO")
            source_task = current_task_id or source["current_task_id"]
            source_draft = _json(draft if draft is not None else json.loads(source["draft_json"] or "{}"))
            changed = con.execute("""UPDATE inbound_work_sessions
                SET status='PAUSED',current_task_id=?,draft_json=?,version=version+1,updated_at=?,last_active_at=?
                WHERE id=? AND version=?""", (source_task, source_draft, timestamp, timestamp, source["id"], source["version"])).rowcount
            if changed != 1:
                raise RuntimeError("Session đã thay đổi bởi thao tác khác; không thể chuyển PO an toàn")
    # One operator has one active session.  The update is inside the same write transaction.
    con.execute("UPDATE inbound_work_sessions SET status='PAUSED',version=version+1,updated_at=? WHERE user_id=? AND status='ACTIVE'", (timestamp, user_id))
    session = _session(con, to_po_id, user_id)
    if session is None:
        cur = _task_for_po(target)
        cur = con.execute("""INSERT INTO inbound_work_sessions(po_id,user_id,status,current_task_id,draft_json,version,created_at,updated_at,last_active_at)
                            VALUES(?,?, 'ACTIVE', ?, '{}', 1, ?, ?, ?)""",
                         (to_po_id, user_id, cur, timestamp, timestamp, timestamp)).lastrowid
        session = con.execute("SELECT * FROM inbound_work_sessions WHERE id=?", (cur,)).fetchone()
    else:
        con.execute("UPDATE inbound_work_sessions SET status='ACTIVE',updated_at=?,last_active_at=?,version=version+1 WHERE id=?", (timestamp, timestamp, session["id"]))
        session = con.execute("SELECT * FROM inbound_work_sessions WHERE id=?", (session["id"],)).fetchone()
    _ensure_tasks(con, session["id"], target, timestamp)
    session = con.execute("SELECT * FROM inbound_work_sessions WHERE id=?", (session["id"],)).fetchone()
    return _payload(con, session, target)


def save_draft(con, user_id, session_id, draft, current_task_id, expected_version):
    if current_task_id not in TASKS:
        raise ValueError("current_task_id không hợp lệ")
    encoded = _json(draft)
    timestamp = now().isoformat(timespec="seconds")
    lock(con)
    changed = con.execute("""UPDATE inbound_work_sessions SET draft_json=?,current_task_id=?,version=version+1,updated_at=?
                           WHERE id=? AND user_id=? AND version=? AND status!='COMPLETED'""",
                         (encoded, current_task_id, timestamp, session_id, user_id, expected_version)).rowcount
    if changed != 1:
        raise RuntimeError("Draft đã thay đổi hoặc session không còn hợp lệ; hãy tải lại")
    return dict(con.execute("SELECT * FROM inbound_work_sessions WHERE id=?", (session_id,)).fetchone())


def pause(con, user_id, session_id, expected_version):
    timestamp = now().isoformat(timespec="seconds")
    lock(con)
    changed = con.execute("UPDATE inbound_work_sessions SET status='PAUSED',version=version+1,updated_at=? WHERE id=? AND user_id=? AND version=? AND status='ACTIVE'",
                         (timestamp, session_id, user_id, expected_version)).rowcount
    if changed != 1:
        raise RuntimeError("Session đã thay đổi hoặc không còn ACTIVE")
    return dict(con.execute("SELECT * FROM inbound_work_sessions WHERE id=?", (session_id,)).fetchone())


def resume(con, user_id, session_id):
    timestamp = now().isoformat(timespec="seconds")
    lock(con)
    session = con.execute("SELECT * FROM inbound_work_sessions WHERE id=? AND user_id=?", (session_id, user_id)).fetchone()
    if session is None:
        raise LookupError("Không tìm thấy Work Session")
    po = _po(con, session["po_id"])
    con.execute("UPDATE inbound_work_sessions SET status='PAUSED',version=version+1,updated_at=? WHERE user_id=? AND status='ACTIVE'", (timestamp, user_id))
    con.execute("UPDATE inbound_work_sessions SET status='ACTIVE',version=version+1,updated_at=?,last_active_at=? WHERE id=?", (timestamp, timestamp, session_id))
    _ensure_tasks(con, session_id, po, timestamp)
    return _payload(con, con.execute("SELECT * FROM inbound_work_sessions WHERE id=?", (session_id,)).fetchone(), po)


def workspace(con, user_id, po_id):
    timestamp = now().isoformat(timespec="seconds")
    lock(con)
    po = _po(con, po_id)
    session = _session(con, po_id, user_id)
    if session is None:
        cur = _task_for_po(po)
        sid = con.execute("""INSERT INTO inbound_work_sessions(po_id,user_id,status,current_task_id,draft_json,version,created_at,updated_at)
                            VALUES(?,?, 'PAUSED', ?, '{}', 1, ?, ?)""", (po_id, user_id, cur, timestamp, timestamp)).lastrowid
        session = con.execute("SELECT * FROM inbound_work_sessions WHERE id=?", (sid,)).fetchone()
    _ensure_tasks(con, session["id"], po, timestamp)
    return _payload(con, con.execute("SELECT * FROM inbound_work_sessions WHERE id=?", (session["id"],)).fetchone(), po)


def sync_po(con, po_id):
    """Đồng bộ các phiên workstation theo trạng thái nghiệp vụ mới của PO."""
    po = _po(con, po_id)
    timestamp = now().isoformat(timespec="seconds")
    sessions = con.execute("SELECT id FROM inbound_work_sessions WHERE po_id=?", (po_id,)).fetchall()
    for session in sessions:
        _ensure_tasks(con, session["id"], po, timestamp)


def queue(con, user_id):
    orders = [dict(x) for x in con.execute("""SELECT o.*,p.sku,p.name,p.unit,p.supplier,p.storage,p.shelf,
           COALESCE(s.status,'NOT_STARTED') AS work_session_status,s.current_task_id,s.updated_at AS session_updated_at,
           (SELECT COUNT(*) FROM po_discrepancies d WHERE d.po_id=o.id AND d.status='pending') AS pending_disc_cnt
           FROM pos o JOIN products p ON p.id=o.product_id
           LEFT JOIN inbound_work_sessions s ON s.po_id=o.id AND s.user_id=?
           ORDER BY CASE o.status WHEN 'pending' THEN 0 WHEN 'rejected' THEN 1 ELSE 2 END,
                    CASE o.priority WHEN 'urgent' THEN 0 ELSE 1 END,o.id DESC""", (user_id,))]
    for o in orders:
        o["progress"] = {"draft": 0, "validated": 25, "scheduled": 50, "ready_area": 75, "arrived": 90, "received": 100, "rejected": 100}.get(o.get("plan_status"), 0)
        o["asn_ready"] = bool(o.get("asn_no") and o.get("asn_exp"))
        o["dock_ready"] = bool(o.get("dock") and o.get("slot_time"))
        if o.get("pending_disc_cnt"):
            o["warning"] = "Đang có lệch PO chờ Nhóm 2 duyệt"
        else:
            o["warning"] = "" if o["asn_ready"] and (o["status"] != "pending" or o["dock_ready"]) else "Cần kiểm tra ASN/Dock"
    return orders
