"""Feature: Nhập hàng (Inbound CV1–CV4): PO/ASN, Time-slot & Dock, chuẩn bị mặt bằng, tem nhãn và nhận kho.
Luật nhận hàng, từ chối tại Dock nằm ở core.py (do_receive, do_reject_po); file này giữ bước lập kế hoạch PO."""
import hashlib
import json
import re
import unicodedata
from datetime import timedelta

from flask import Blueprint, g, jsonify, request

from ..core import (audit, create_po, do_receive, do_reject_po, list_po_discrepancies, notify_team, open_po, po_flag,
                    reconcile_po_delivery, run, zone_bins, zone_used)
from ..db import as_day, as_int, bad, body, day, db, lock, now, rows, text
from ..storage_ai import slotting_recommend
from ..xlsx import excel_date_to_iso, extract_text_from_upload
from ..inbound_intelligence import analyze_pos, validate_recommendation
from ..ai import inbound as inbound_agent
from ..ai.llm import LLMError, cfg, ready
from .. import inbound_workstation

bp = Blueprint("inbound", __name__)

SLOTS = ["07:30-08:30", "08:30-09:30", "09:30-10:30", "10:30-11:30", "13:30-14:30", "14:30-15:30", "15:30-16:30"]


def _plain(s):
    s = unicodedata.normalize("NFD", str(s or ""))
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    return s.replace("đ", "d").replace("Đ", "d").lower().strip()


def parse_po_text(con, raw_text):
    """Bóc tách nội dung Excel (.xlsx)/CSV/Text thành danh sách dòng PO chuẩn hóa SKU, kiểm tra ASN và sức chứa kho."""
    prods = rows(con, "SELECT * FROM products ORDER BY sku")
    zs = {z["storage"]: z for z in rows(con, "SELECT * FROM zones")}
    used_map = {st: zone_used(con, z["code"]) for st, z in zs.items()}
    lines = [ln.strip() for ln in str(raw_text or "").splitlines() if ln.strip()]
    out = []

    for idx, ln in enumerate(lines, 1):
        low = _plain(ln)
        if idx == 1 and ("sku" in low or "san pham" in low or "so luong" in low) and not re.search(r"\d+", ln):
            continue
        parts = [p.strip() for p in re.split(r"[,;\t|]+", ln)]
        while parts and not parts[-1]:
            parts.pop()
        if len(parts) < 2:
            out.append({
                "line": idx, "raw": ln, "ok": False, "confidence": "low",
                "warn": "Thiếu cột bắt buộc (cần ít nhất: Mã/Tên sản phẩm, Số lượng)",
            })
            continue

        p_raw, q_raw = parts[0], parts[1]
        eta_raw = parts[2] if len(parts) >= 3 else ""
        asn_no = parts[3] if len(parts) >= 4 else ""
        asn_uom = parts[4] if len(parts) >= 5 and parts[4] else "thùng"
        exp_raw = parts[5] if len(parts) >= 6 else ""
        qc_raw = _plain(parts[6]) if len(parts) >= 7 else ""

        m_q = re.search(r"\d+", q_raw)
        qty = int(m_q.group()) if m_q else 0
        eta = excel_date_to_iso(eta_raw, day(1))
        asn_exp = excel_date_to_iso(exp_raw, "") if exp_raw else ""
        need_qc = qc_raw in ("1", "co", "yes", "true", "qc", "x")   # SKU qc=1 trong danh mục cộng thêm bên dưới

        pp = _plain(p_raw)
        best_p, best_sc = None, 0.0
        for p in prods:
            if _plain(p["sku"]) == pp or _plain(p["sku"]) in pp:
                best_p, best_sc = p, 1.0
                break
            toks = [t for t in re.split(r"\W+", pp) if len(t) >= 2]
            np_txt = _plain(p["name"])
            if toks:
                hit = sum(1 for t in toks if t in np_txt) / len(toks)
                if hit > best_sc:
                    best_p, best_sc = p, hit

        warns = []
        cap_ok = True
        prio = "standard"
        zone_code, free_cap = "", 0

        if not best_p or best_sc < 0.4:
            warns.append("Không khớp mã SKU trong danh mục kho")
        else:
            if best_sc < 0.85:
                warns.append(f"Khớp gần đúng ({int(best_sc * 100)}%) — cần kiểm tra lại SKU")
            prio = po_flag(best_p["storage"], best_p["shelf"])
            need_qc = need_qc or bool(best_p["qc"])
            z = zs.get(best_p["storage"])
            if z:
                zone_code = z["code"]
                free_cap = max(0, z["cap"] - used_map[best_p["storage"]])
                if qty > free_cap:
                    cap_ok = False
                    warns.append(f"Vượt sức chứa trống {z['name']} (chỉ còn {free_cap} thùng)")
                elif z["cap"] and (used_map[best_p["storage"]] + qty) / z["cap"] >= 0.85:
                    warns.append(f"{z['name']} sẽ đạt ≥85% sức chứa sau khi nhập")
            if asn_uom.strip().lower() != (best_p["unit"] or "thùng").strip().lower():
                warns.append(f"Sai UOM: PO dùng '{best_p['unit']}' nhưng file ghi '{asn_uom}'")
        if qty <= 0:
            warns.append("Số lượng phải > 0")
        if not asn_no:
            warns.append("Thiếu mã ASN (vẫn tạo được PO để bổ sung ở CV1)")
        if not asn_exp:
            warns.append("Chưa có HSD dự kiến trên ASN")

        ok = bool(best_p and best_sc >= 0.4 and qty > 0 and cap_ok)
        conf = "high" if (ok and best_sc >= 0.85 and asn_no and asn_exp and not any("Sai UOM" in w for w in warns)) else "low"
        out.append({
            "line": idx, "raw": ln,
            "product_id": best_p["id"] if best_p else None,
            "sku": best_p["sku"] if best_p else "?",
            "product_name": best_p["name"] if best_p else p_raw,
            "storage": best_p["storage"] if best_p else "",
            "zone_code": zone_code, "free_cap": free_cap,
            "qty": qty, "eta": eta, "asn_no": asn_no, "asn_uom": asn_uom, "asn_exp": asn_exp,
            "need_qc": need_qc, "priority": prio,
            "confidence": conf, "ok": ok, "warn": "; ".join(warns),
        })
    return out


def pre_lot(o):
    """Mã lô tạm dán tem khi chưa có lô từ ASN: L<số SKU>-<MMDD hôm nay>-<MMDD hạn dự kiến>."""
    exp = (o["asn_exp"] or day(o["shelf"] or 90)).replace("-", "")
    return f"{o['sku'].replace('SKU-', 'L')}-{day().replace('-', '')[4:]}-{exp[4:]}"


def _enrich_po(con, o, busy_slots):
    """Bổ sung kiểm tra tự động cho từng PO: rà soát ASN, cờ ưu tiên, gợi ý Dock/Time-slot, kiểm tra mặt bằng, tem FEFO."""
    issues = []
    if not o["asn_no"]:
        issues.append("Thiếu thông báo giao hàng trước (ASN)")
    if not o["asn_exp"]:
        issues.append("Thiếu hạn sử dụng (HSD) dự kiến từ NCC")
    if (o["asn_uom"] or "thùng").strip().lower() != (o["unit"] or "thùng").strip().lower():
        issues.append(f"Sai lệch đơn vị tính: PO đặt '{o['unit']}' nhưng ASN khai báo '{o['asn_uom']}'")

    priority = po_flag(o["storage"], o["shelf"])

    # CV2: Gợi ý 3 phương án Dock (luồng chữ U) + Time-slot + nhân sự/xe nâng
    docks = ("N1", "N2") if o["storage"] in ("chilled", "frozen") else ("N3", "N4")
    est_min = max(25, min(90, int(15 + (o["qty"] * (o["weight_kg"] or 8)) / 70)))
    workers = 3 if o["qty"] >= 200 else 2
    forklift = "Xe nâng điện kho lạnh" if o["storage"] in ("chilled", "frozen") else "Xe nâng tay / điện tiêu chuẩn"
    dock_opts = []
    for sl in SLOTS:
        for dk in docks:
            if (o["eta"], dk, sl) not in busy_slots:
                dock_opts.append({
                    "dock": dk, "slot": sl, "est_min": est_min, "workers": workers, "forklift": forklift,
                    "reason": f"Cửa {dk} sát khu {'lạnh' if dk in ('N1', 'N2') else 'khô/mỹ phẩm'} (luồng chữ U), trống lịch",
                })
                if len(dock_opts) >= 3:
                    break
        if len(dock_opts) >= 3:
            break

    # CV3: Kiểm tra mặt bằng 3 vùng (Staging, Quarantine, Storage Zone đích)
    z = con.execute("SELECT * FROM zones WHERE storage=?", (o["storage"],)).fetchone()
    z_used = zone_used(con, z["code"]) if z else 0
    z_pct = round(z_used / z["cap"] * 100, 1) if z and z["cap"] else 0
    z_after = round((z_used + o["qty"]) / z["cap"] * 100, 1) if z and z["cap"] else 0
    used_bins = con.execute("SELECT COUNT(DISTINCT bin) FROM batches WHERE zone=? AND qty>0", (z["code"],)).fetchone()[0] if z else 0
    tot_bins = zone_bins(z) if z else 0
    area_warns = []
    need_qc = 1 if o["need_qc"] or o.get("qc") else 0
    if z_after >= 85:
        area_warns.append(f"{z['name']} sẽ đạt {z_after}% sức chứa — nhắc Storage giải phóng kệ/dồn lô")
    if z and not (z["tmin"] <= z["temp"] <= z["tmax"]):
        area_warns.append(f"Nhiệt độ {z['name']} đang {z['temp']}°C ngoài ngưỡng {z['tmin']:g}..{z['tmax']:g}°C")
    if need_qc:
        area_warns.append("Đã giữ chỗ tại Khu 8 (Quarantine/QC) để lấy mẫu kiểm định trước khi lên kệ")

    # CV4: Sinh sẵn mã lô chuẩn FEFO + ký hiệu tem tạm + checklist hành động
    pre_batch = o["pre_batch"] or o["asn_batch"] or pre_lot(o)
    badges = []
    if o["storage"] == "frozen":
        badges.append("❄ Đông lạnh ≤ -18°C")
    elif o["storage"] == "chilled":
        badges.append("❄ Hàng mát 2–8°C")
    if need_qc:
        badges.append("⚠ QC Cách ly")
    if o["fragile"]:
        badges.append("🍷 Dễ vỡ/móp")
    checklist = [
        f"Đối chiếu mã lịch hẹn {o['dock'] or 'Dock'} ({o['slot_time'] or 'chưa chốt'}) và cấp thẻ an toàn cổng",
        f"Kiểm đếm thực tế đủ {o['qty']} {o['unit']} ({o['sku']}), dán tem tạm {pre_batch}",
    ]
    if o["storage"] == "frozen":
        checklist.insert(0, "Đo nhiệt độ thùng xe lạnh trước khi mở cửa — yêu cầu ≤ -18°C")
    elif o["storage"] == "chilled":
        checklist.insert(0, "Đo nhiệt độ hàng mát khi hạ — yêu cầu 2–8°C và kiểm tra HSD còn đủ chuẩn")
    if need_qc:
        checklist.append("Lấy mẫu kiểm định chất lượng tại Khu 8 trước khi đẩy lên kệ chính")

    try:   # ô kệ gợi ý tham khảo cho Nhóm 2 (Slotting: ràng buộc cứng + ABC lấy hàng + COI + FEFO)
        top = slotting_recommend(con, o["product_id"], o["qty"], o["asn_exp"] or "")["suggestions"][:1] if o["status"] == "pending" else []
    except ValueError:
        top = []
    return {
        **o,
        "need_qc": need_qc,
        "slot_hint": top[0] if top else None,
        "priority": priority,
        "ai_issues": issues,
        "dock_opts": dock_opts,
        "area_check": {
            "zone_code": z["code"] if z else "", "zone_name": z["name"] if z else "",
            "zone_pct": z_pct, "zone_after_pct": z_after,
            "free_bins": max(0, tot_bins - used_bins), "total_bins": tot_bins,
            "qc_reserved": bool(need_qc), "warnings": area_warns,
        },
        "pre_label": {"batch_id": pre_batch, "badges": badges, "checklist": checklist},
    }


@bp.get("/api/pos")
def api_pos():
    """Danh sách PO kèm phân tích kiểm tra (CV1–CV4), hồ sơ đối chiếu lệch và biên bản từ chối tại Dock."""
    con = db()
    view = request.args.get("view", "active")
    status_sql = "" if view == "history" else "WHERE o.status='pending'"
    raw = rows(
        con,
        f"""SELECT o.*, p.sku, p.name, p.cat, p.barcode, p.unit, p.pack, p.dims, p.tmin, p.tmax, p.qc, p.price,
                   p.supplier, p.storage, p.shelf, p.weight_kg, p.fragile
           FROM pos o JOIN products p ON p.id=o.product_id {status_sql}
           ORDER BY CASE o.status WHEN 'pending' THEN 0 WHEN 'rejected' THEN 1 ELSE 2 END, o.id DESC""",
    )
    rejs_by_po = {}
    for r in rows(con, "SELECT * FROM dock_rejections ORDER BY id DESC"):
        rejs_by_po.setdefault(r["po_id"], []).append(r)
    discs_by_po = {}
    for d in list_po_discrepancies(con):
        discs_by_po.setdefault(d["po_id"], []).append(d)
    busy = {(r["eta"], r["dock"], r["slot_time"]) for r in raw if r["status"] == "pending" and r["dock"] and r["slot_time"]}
    out = [
        {
            **_enrich_po(con, o, busy),
            "rejections": rejs_by_po.get(o["id"], []),
            "discrepancies": discs_by_po.get(o["id"], []),
            "pending_disc": next((x for x in discs_by_po.get(o["id"], []) if x["status"] == "pending"), None),
        }
        for o in raw
    ]
    con.close()
    return jsonify(out)


def _workstation_validation(po, task_id):
    """Read-only gate derived from the existing inbound workflow rules."""
    checks = {
        "cv1": bool(po["asn_no"] and po["asn_exp"] and
                    (po["asn_uom"] or "thùng").strip().lower() == (po["unit"] or "thùng").strip().lower()),
        "cv2": bool(po["dock"] and po["slot_time"] and po["plan_status"] in ("scheduled", "ready_area", "arrived", "received")),
        "cv3": bool(po["area_ready"] and po["plan_status"] in ("ready_area", "arrived", "received")),
        "cv4": po["status"] in ("received", "rejected"),
    }
    messages = {
        "cv1": "ASN, HSD và UOM phải hợp lệ",
        "cv2": "Cần chốt Dock và time-slot hợp lệ",
        "cv3": "Cần xác nhận mặt bằng sẵn sàng",
        "cv4": "Cần hoàn tất nhận kho hoặc lập biên bản từ chối tại Dock",
    }
    return {"valid": checks[task_id], "task_id": task_id,
            "message": "Đạt điều kiện nghiệp vụ" if checks[task_id] else messages[task_id],
            "evidence": {"plan_status": po["plan_status"], "status": po["status"],
                         "asn_ready": bool(po["asn_no"] and po["asn_exp"]),
                         "dock_ready": bool(po["dock"] and po["slot_time"]),
                         "area_ready": bool(po["area_ready"])}}


@bp.get("/api/inbound/workstation/queue")
def api_workstation_queue():
    con = db()
    try:
        return jsonify(items=inbound_workstation.queue(con, g.user["id"]))
    finally:
        con.close()


@bp.get("/api/inbound/workstation/orders/<int:po_id>")
def api_workstation_order(po_id):
    con = db()
    try:
        out = inbound_workstation.workspace(con, g.user["id"], po_id)
        con.commit()
        return jsonify(out)
    except LookupError as exc:
        return bad(str(exc), 404)
    finally:
        con.close()


@bp.post("/api/inbound/workstation/sessions/switch")
def api_workstation_switch():
    d = body()
    try:
        po_id = as_int(d.get("to_po_id"), "PO đích")
        from_po_id = as_int(d["from_po_id"], "PO hiện tại") if d.get("from_po_id") is not None else None
        expected = as_int(d["expected_version"], "version") if d.get("expected_version") is not None else None
        out = inbound_workstation.switch(con := db(), g.user["id"], po_id, from_po_id,
                                         text(d.get("current_task_id")) or None, d.get("draft"), expected)
        con.commit()
        return jsonify(out)
    except (ValueError, LookupError) as exc:
        if 'con' in locals(): con.rollback()
        return bad(str(exc))
    except RuntimeError as exc:
        if 'con' in locals(): con.rollback()
        return bad(str(exc), 409)
    finally:
        if 'con' in locals(): con.close()


@bp.post("/api/inbound/workstation/sessions/<int:session_id>/draft")
def api_workstation_draft(session_id):
    d = body()
    con = db()
    try:
        expected = as_int(d.get("expected_version"), "version")
        out = inbound_workstation.save_draft(con, g.user["id"], session_id, d.get("draft", {}),
                                             text(d.get("current_task_id")), expected)
        con.commit()
        return jsonify(ok=True, session_id=session_id, version=out["version"], status="SAVED")
    except (ValueError, KeyError) as exc:
        con.rollback(); return bad(str(exc))
    except RuntimeError as exc:
        con.rollback(); return bad(str(exc), 409)
    finally:
        con.close()


@bp.post("/api/inbound/workstation/sessions/<int:session_id>/pause")
def api_workstation_pause(session_id):
    con = db()
    try:
        expected = as_int(body().get("expected_version"), "version")
        out = inbound_workstation.pause(con, g.user["id"], session_id, expected)
        con.commit()
        return jsonify(ok=True, session_id=session_id, version=out["version"], status=out["status"])
    except (ValueError, KeyError) as exc:
        con.rollback(); return bad(str(exc))
    except (LookupError, RuntimeError) as exc:
        con.rollback(); return bad(str(exc), 409)
    finally:
        con.close()


@bp.post("/api/inbound/workstation/sessions/<int:session_id>/resume")
def api_workstation_resume(session_id):
    con = db()
    try:
        out = inbound_workstation.resume(con, g.user["id"], session_id)
        con.commit()
        return jsonify(out)
    except LookupError as exc:
        con.rollback(); return bad(str(exc), 404)
    finally:
        con.close()


@bp.post("/api/inbound/workstation/sessions/<int:session_id>/tasks/<task_id>/validate")
def api_workstation_validate_task(session_id, task_id):
    if task_id not in inbound_workstation.TASKS:
        return bad("Task không hợp lệ")
    con = db()
    try:
        session = con.execute("SELECT * FROM inbound_work_sessions WHERE id=? AND user_id=?", (session_id, g.user["id"])).fetchone()
        if not session: return bad("Không tìm thấy Work Session", 404)
        po = con.execute("SELECT o.*,p.unit FROM pos o JOIN products p ON p.id=o.product_id WHERE o.id=?", (session["po_id"],)).fetchone()
        result = _workstation_validation(po, task_id)
        timestamp = now().isoformat(timespec="seconds")
        with con:
            lock(con)
            con.execute("UPDATE inbound_work_tasks SET status=?,validation_json=?,updated_at=? WHERE session_id=? AND task_id=?",
                        ("IN_PROGRESS" if not result["valid"] else "COMPLETED", json.dumps(result, ensure_ascii=False), timestamp, session_id, task_id))
        return jsonify(result)
    finally:
        con.close()


@bp.post("/api/inbound/workstation/sessions/<int:session_id>/tasks/<task_id>/complete")
def api_workstation_complete_task(session_id, task_id):
    if task_id not in inbound_workstation.TASKS:
        return bad("Task không hợp lệ")
    con = db()
    try:
        session = con.execute("SELECT * FROM inbound_work_sessions WHERE id=? AND user_id=?", (session_id, g.user["id"])).fetchone()
        if not session: return bad("Không tìm thấy Work Session", 404)
        po = con.execute("SELECT o.*,p.unit FROM pos o JOIN products p ON p.id=o.product_id WHERE o.id=?", (session["po_id"],)).fetchone()
        result = _workstation_validation(po, task_id)
        if not result["valid"]: return bad(result["message"], 409)
        timestamp = now().isoformat(timespec="seconds")
        with con:
            lock(con)
            con.execute("UPDATE inbound_work_tasks SET status='COMPLETED',validation_json=?,updated_at=? WHERE session_id=? AND task_id=?",
                        (json.dumps(result, ensure_ascii=False), timestamp, session_id, task_id))
        return jsonify(ok=True, task_id=task_id, status="COMPLETED")
    finally:
        con.close()


@bp.get("/api/ai/inbound/analysis")
def api_inbound_analysis():
    """Phân tích PO đã lọc theo quyền po.view; endpoint chỉ đọc và không gọi LLM."""
    con = db()
    try:
        items = rows(con, """SELECT o.*, p.sku, p.name, p.unit, p.supplier, p.storage, p.shelf
                            FROM pos o JOIN products p ON p.id=o.product_id ORDER BY o.id DESC LIMIT 500""")
        return jsonify(analyze_pos(items))
    finally:
        con.close()


@bp.get("/api/ai/health")
def api_ai_health():
    return jsonify(ready=ready(), provider="openrouter-compatible", model=cfg()["model"],
                   inbound_model=cfg()["inbound_model"],
                   timeout=cfg()["timeout"], mode="hybrid-rules-agent")


def _po_scope(con):
    return rows(con, """SELECT o.*, p.sku, p.name, p.unit, p.supplier, p.storage, p.shelf
                       FROM pos o JOIN products p ON p.id=o.product_id ORDER BY o.id DESC LIMIT 500""")


@bp.post("/api/ai/recommendations/refresh")
def api_ai_refresh():
    con = db()
    try:
        analysis = analyze_pos(_po_scope(con))
        timestamp = now().isoformat(timespec="seconds")
        expires = (now() + timedelta(hours=24)).isoformat(timespec="seconds")
        fingerprints = [hashlib.sha256(json.dumps([f["entity_id"], f["field"], f["result"], f["actual"]],
                                                   sort_keys=True, ensure_ascii=False).encode()).hexdigest()
                        for f in analysis["findings"]]
        with con:
            lock(con)
            if fingerprints:
                marks = ",".join("?" for _ in fingerprints)
                con.execute(f"UPDATE inbound_recommendations SET status='expired',updated_at=? WHERE status='pending' AND fingerprint NOT IN ({marks})",
                            (timestamp, *fingerprints))
            else:
                con.execute("UPDATE inbound_recommendations SET status='expired',updated_at=? WHERE status='pending'", (timestamp,))
            run_id = con.execute("INSERT INTO inbound_ai_runs(created_at,created_by,model,status,summary) VALUES(?,?,?,?,?)",
                                 (timestamp, g.user["id"], cfg()["model"] if ready() else None,
                                  "rules_only", f"{len(analysis['findings'])} finding(s); AI annotation not run" )).lastrowid
            for finding in analysis["findings"]:
                evidence = finding["evidence"]
                fingerprint = hashlib.sha256(json.dumps([finding["entity_id"], finding["field"], finding["result"], finding["actual"]], sort_keys=True, ensure_ascii=False).encode()).hexdigest()
                title = finding["message"][:160]
                target = {"verify_asn": "cv1", "verify_expiry": "cv1", "verify_eta": "cv1",
                          "verify_quantity": "cv1", "schedule_dock": "cv2", "review_receiving": "cv4"}.get(finding["suggested_action"], "cv1")
                rec = {"entity_type": "purchase_order", "entity_id": finding["entity_id"],
                       "priority": finding["severity"], "category": finding["field"], "title": title,
                       "reason": finding["condition"], "evidence": evidence,
                       "suggested_action": finding["suggested_action"], "target_page": "/#/inb",
                       "target_step": target}
                valid, why = validate_recommendation(con, g.user, rec)
                if not valid:
                    continue
                con.execute("""INSERT OR IGNORE INTO inbound_recommendations
                    (run_id,po_id,po_no,fingerprint,priority,category,title,reason,evidence,suggested_action,target_step,target_page,status,created_at,expires_at,updated_at)
                    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?)""",
                    (run_id, evidence.get("po_id"), finding["entity_id"], fingerprint, finding["severity"],
                     finding["field"], title, finding["condition"], json.dumps(evidence, ensure_ascii=False),
                     finding["suggested_action"], target, rec["target_page"], timestamp, expires, timestamp))
        return jsonify(run_id=run_id, status="rules_only", analysis=analysis), 201
    except Exception:
        con.rollback()
        return bad("Không thể làm mới đề xuất Inbound", 500)
    finally:
        con.close()


@bp.get("/api/ai/recommendations")
def api_ai_recommendations():
    con = db()
    try:
        items = rows(con, """SELECT r.*,p.id AS entity_id FROM inbound_recommendations r
                            LEFT JOIN pos p ON p.id=r.po_id WHERE r.status IN ('pending','accepted')
                            ORDER BY CASE r.priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
                            r.created_at DESC LIMIT 200""")
        for item in items:
            item["evidence"] = json.loads(item["evidence"])
            item["recommendation_id"] = f"REC-{item['id']:06d}"
        return jsonify(items=items)
    finally:
        con.close()


@bp.get("/api/ai/recommendations/<int:rec_id>")
def api_ai_recommendation_detail(rec_id):
    con = db()
    try:
        item = con.execute("SELECT * FROM inbound_recommendations WHERE id=?", (rec_id,)).fetchone()
        if not item:
            return bad("Không tìm thấy đề xuất", 404)
        out = dict(item)
        out["evidence"] = json.loads(out["evidence"])
        out["recommendation_id"] = f"REC-{rec_id:06d}"
        out["history"] = rows(con, """SELECT e.from_status,e.to_status,e.note,e.created_at,u.username
                                      FROM inbound_recommendation_events e JOIN users u ON u.id=e.actor_id
                                      WHERE e.recommendation_id=? ORDER BY e.id""", (rec_id,))
        return jsonify(out)
    finally:
        con.close()


@bp.post("/api/ai/recommendations/<int:rec_id>/decision")
def api_ai_recommendation_decision(rec_id):
    d = body()
    decision = text(d.get("decision"))
    note = text(d.get("note"))
    if decision not in ("accepted", "dismissed", "completed") or len(note) > 500:
        return bad("Quyết định hoặc ghi chú không hợp lệ")
    con = db()
    try:
        with con:
            lock(con)
            rec = con.execute("SELECT * FROM inbound_recommendations WHERE id=?", (rec_id,)).fetchone()
            if rec is None:
                return bad("Không tìm thấy đề xuất", 404)
            allowed_from = {"accepted": {"pending"}, "dismissed": {"pending", "accepted"},
                            "completed": {"accepted"}}
            if rec["status"] not in allowed_from[decision]:
                return bad("Không thể chuyển đề xuất từ trạng thái hiện tại", 409)
            if decision == "completed":
                po = con.execute("SELECT o.*,p.sku,p.name,p.unit,p.supplier,p.storage,p.shelf FROM pos o JOIN products p ON p.id=o.product_id WHERE o.id=?",
                                 (rec["po_id"],)).fetchone()
                evidence = json.loads(rec["evidence"])
                remains = po is not None and any(
                    f["field"] == rec["category"] and f["suggested_action"] == rec["suggested_action"]
                    and f["evidence"] == evidence for f in analyze_pos([dict(po)])["findings"])
                if remains:
                    return bad("Chưa thể xác nhận hoàn tất: điều kiện finding vẫn còn", 409)
            timestamp = now().isoformat(timespec="seconds")
            con.execute("UPDATE inbound_recommendations SET status=?,updated_at=? WHERE id=?",
                        (decision, timestamp, rec_id))
            con.execute("INSERT INTO inbound_recommendation_events(recommendation_id,actor_id,from_status,to_status,note,created_at) VALUES(?,?,?,?,?,?)",
                        (rec_id, g.user["id"], rec["status"], decision, note or None, timestamp))
        return jsonify(ok=True, recommendation_id=f"REC-{rec_id:06d}", status=decision)
    finally:
        con.close()


@bp.post("/api/ai/assistant")
def api_ai_assistant():
    d = body()
    question = text(d.get("text"))
    if not question or len(question) > 1000:
        return bad("Câu hỏi cần có nội dung và tối đa 1000 ký tự")
    history = d.get("history") if isinstance(d.get("history"), list) else []
    history = [{"role": m["role"], "content": str(m.get("content", ""))[:2000]}
               for m in history[-6:] if isinstance(m, dict) and m.get("role") in ("user", "assistant")]
    con = db()
    try:
        po_id = d.get("po_id")
        context = ""
        if po_id is not None:
            try:
                po_id = as_int(po_id, "PO")
                po = con.execute("""SELECT o.po_no,o.status,o.plan_status,o.qty,o.recv,o.eta,o.asn_no,o.asn_exp,o.dock,o.slot_time,
                                   p.sku,p.name,p.supplier FROM pos o JOIN products p ON p.id=o.product_id WHERE o.id=?""", (po_id,)).fetchone()
            except ValueError:
                po = None
            if po is None:
                return bad("PO context không tồn tại", 404)
            context = (f"\n\n[PO CONTEXT — chỉ dùng để trả lời, không tự cập nhật dữ liệu] "
                       f"PO {po['po_no']}, SKU {po['sku']} {po['name']}, NCC {po['supplier']}, "
                       f"status={po['status']}, plan_status={po['plan_status']}, qty={po['qty']}, recv={po['recv']}, "
                       f"ETA={po['eta']}, ASN={po['asn_no'] or '-'}, HSD={po['asn_exp'] or '-'}, "
                       f"Dock={po['dock'] or '-'}, slot={po['slot_time'] or '-'}")
        answer = inbound_agent.ask(con, g.user, question + context, history)
        return jsonify(**answer)
    except LLMError as exc:
        return bad(str(exc), 502)
    finally:
        con.close()


@bp.get("/api/pos/rejections")
def api_po_rejections():
    """Danh sách biên bản từ chối & trả hàng NCC ngay tại cửa nhập (Dock Rejection / RTV)."""
    con = db()
    items = rows(
        con,
        """SELECT r.*, p.id AS product_id, COALESCE(p.unit, 'thùng') AS unit, p.pack, COALESCE(p.price, 0) AS unit_price
           FROM dock_rejections r LEFT JOIN products p ON p.sku=r.sku ORDER BY r.id DESC LIMIT 100""",
    )
    con.close()
    return jsonify(items)


@bp.post("/api/pos")
def api_po_add():
    """Tạo PO mới, tự đánh số PO-xxx và gắn cờ ưu tiên; ngày đến mặc định là ngày mai.
    Body: {product_id, qty, eta?, asn_no?, asn_uom?, asn_exp?, asn_batch?, need_qc?}."""
    d = body()   # body hỏng -> {} -> báo lỗi 400 thay vì lỗi 500
    try:
        pid, qty = as_int(d.get("product_id"), "Sản phẩm"), as_int(d.get("qty") or 0, "Số lượng")
    except ValueError:
        return bad("Cần chọn sản phẩm và nhập số lượng")
    asn = {k: text(d.get(k)) for k in ("asn_no", "asn_uom", "asn_exp", "asn_batch")}
    asn["need_qc"] = d.get("need_qc") in (True, 1, "1", "true", "on")
    # run() khóa trước khi đếm số PO, nên 2 PO tạo cùng lúc không trùng số; luật nằm ở core.create_po
    return run(lambda con: {"po_no": create_po(con, pid, qty, text(d.get("eta")) or day(1), asn)})


@bp.post("/api/pos/parse")
def api_po_parse():
    """CV1: Bóc tách file Excel (.xlsx) / CSV / văn bản đơn mua hàng (PO/ASN), chuẩn hóa SKU, kiểm tra sức chứa.
    Chỉ đọc, không ghi: người dùng xem lại rồi tạo từng PO qua POST /api/pos."""
    f = request.files.get("file")
    if f and f.filename:
        try:
            raw = extract_text_from_upload(f)
        except ValueError as e:
            return bad(str(e))
    else:
        raw = text(body().get("text"))
    if not raw.strip():
        return bad("Nội dung file hoặc danh sách PO đang trống")
    con = db()
    try:
        items = parse_po_text(con, raw)
    finally:
        con.close()
    return jsonify(items=items)


def set_asn(con, po_id, d):
    """CV1: ghi chứng từ ASN (mã ASN, đơn vị tính, lô & HSD dự kiến, yêu cầu QC) cho PO còn chờ."""
    po = open_po(con, po_id)
    no, uom, exp, lot = text(d.get("asn_no")), text(d.get("asn_uom")) or "thùng", text(d.get("asn_exp")), text(d.get("asn_batch"))
    exp = as_day(exp, "HSD dự kiến trên ASN") if exp else None
    qc = 1 if d.get("need_qc") in (True, 1, "1", "true", "on") or po["qc"] else 0   # SKU qc=1 không tắt QC được
    con.execute("UPDATE pos SET asn_no=?, asn_uom=?, asn_exp=?, asn_batch=?, need_qc=? WHERE id=?",
                (no or None, uom, exp, lot or None, qc, po_id))
    audit(con, "inbound", "Cập nhật ASN", po["po_no"], f"ASN={no or '-'}, UOM={uom}, HSD={exp or '-'}")


@bp.post("/api/pos/<int:po_id>/asn")
def api_po_asn(po_id):
    return run(set_asn, po_id, body())


def validate_po(con, po_id):
    """CV1: PO đủ ASN + HSD và đúng đơn vị tính thì khóa chứng từ, chuyển sang 'Sẵn sàng xếp lịch'."""
    po = open_po(con, po_id)
    if not po["asn_no"] or not po["asn_exp"]:
        raise ValueError("Chưa thể xác nhận: cần bổ sung mã ASN và hạn sử dụng dự kiến trước")
    if (po["asn_uom"] or "").strip().lower() != (po["unit"] or "thùng").strip().lower():
        raise ValueError(f"Sai lệch đơn vị tính ({po['asn_uom']} != {po['unit']}), hãy chuẩn hóa ASN trước")
    con.execute("UPDATE pos SET plan_status='validated' WHERE id=?", (po_id,))
    inbound_workstation.sync_po(con, po_id)
    audit(con, "inbound", "Xác nhận PO hợp lệ", po["po_no"], f"Đã khóa chứng từ {po['asn_no']}, chuyển sang Sẵn sàng xếp lịch")


@bp.post("/api/pos/<int:po_id>/validate")
def api_po_validate(po_id):
    return run(validate_po, po_id)


def schedule_po(con, po_id, dock, slot, workers, est, lift):
    """CV2: chốt khung giờ (Time-slot), cửa nhập N1-N4, nhân sự và xe nâng; chặn trùng cửa + giờ trong cùng ngày."""
    if dock not in ("N1", "N2", "N3", "N4") or slot not in SLOTS:
        raise ValueError("Cần chọn cửa nhập (N1–N4) và khung giờ hợp lệ")
    if workers <= 0 or est <= 0:
        raise ValueError("Số nhân sự và thời gian dỡ phải lớn hơn 0")
    po = open_po(con, po_id)
    clash = con.execute("SELECT po_no FROM pos WHERE id!=? AND status='pending' AND eta=? AND dock=? AND slot_time=?",
                        (po_id, po["eta"], dock, slot)).fetchone()
    if clash:
        raise ValueError(f"Trùng khung giờ {slot} tại cửa {dock} với {clash['po_no']}, hãy chọn khung trống khác")
    lift = lift or ("Xe nâng điện kho lạnh" if po["storage"] in ("chilled", "frozen") else "Xe nâng tiêu chuẩn")
    con.execute("UPDATE pos SET dock=?, slot_time=?, est_min=?, workers=?, forklift=?, plan_status='scheduled' WHERE id=?",
                (dock, slot, est, workers, lift, po_id))
    inbound_workstation.sync_po(con, po_id)
    audit(con, "inbound", "Chốt lịch Time-slot", po["po_no"], f"Cửa {dock} ({slot}), {workers} nhân sự, {lift}")
    notify_team(con, "storage", f"Đã chốt lịch {po['po_no']} ({po['sku']}, {po['qty']} thùng) vào cửa {dock} khung {slot}. "
                                "Nhờ tổ Lưu trữ chuẩn bị kệ trống.", po["po_no"])


@bp.post("/api/pos/<int:po_id>/schedule")
def api_po_schedule(po_id):
    d = body()
    try:
        workers, est = as_int(d.get("workers") or 2, "Số nhân sự"), as_int(d.get("est_min") or 45, "Thời gian dỡ")
    except ValueError as e:
        return bad(str(e))
    return run(schedule_po, po_id, text(d.get("dock")), text(d.get("slot_time")), workers, est, text(d.get("forklift")))


def area_ready(con, po_id):
    """CV3: xác nhận mặt bằng Staging, khu cách ly QC và kệ đích đã sẵn sàng đón hàng."""
    po = open_po(con, po_id)
    con.execute("UPDATE pos SET area_ready=1, plan_status='ready_area' WHERE id=?", (po_id,))
    inbound_workstation.sync_po(con, po_id)
    audit(con, "inbound", "Xác nhận sẵn sàng mặt bằng", po["po_no"], "Khu hạ hàng, khu QC và kệ mục tiêu đã thông thoáng, đạt chuẩn")


@bp.post("/api/pos/<int:po_id>/area-ready")
def api_po_area_ready(po_id):
    return run(area_ready, po_id)


def rewind_po(con, po_id, target_step):
    """Lùi workflow có kiểm soát; không cho sửa ngược PO đã cộng tồn."""
    if target_step not in ("cv1", "cv2", "cv3"):
        raise ValueError("Bước quay lại không hợp lệ")
    po = open_po(con, po_id)
    if po["status"] != "pending":
        raise ValueError("PO đã kết thúc, không thể quay lại workflow")
    current = {"draft": 0, "validated": 1, "scheduled": 2, "ready_area": 3, "arrived": 4}.get(po["plan_status"] or "draft", 0)
    target = {"cv1": 0, "cv2": 1, "cv3": 2}[target_step]
    if target >= current:
        raise ValueError("PO chưa đi qua bước này")
    if target_step == "cv1":
        con.execute("UPDATE pos SET plan_status='draft',dock=NULL,slot_time=NULL,est_min=COALESCE(est_min,45),workers=COALESCE(workers,2),forklift=NULL,area_ready=0,gate_pass=NULL,plate=NULL,driver=NULL,pre_batch=NULL WHERE id=?", (po_id,))
    elif target_step == "cv2":
        con.execute("UPDATE pos SET plan_status='validated',area_ready=0,gate_pass=NULL,plate=NULL,driver=NULL,pre_batch=NULL WHERE id=?", (po_id,))
    else:
        con.execute("UPDATE pos SET plan_status='scheduled',area_ready=0,gate_pass=NULL,plate=NULL,driver=NULL,pre_batch=NULL WHERE id=?", (po_id,))
    inbound_workstation.sync_po(con, po_id)
    audit(con, "inbound", "Quay lại bước workflow", po["po_no"], f"Quay lại {target_step} theo yêu cầu vận hành")


@bp.post("/api/pos/<int:po_id>/rewind")
def api_po_rewind(po_id):
    return run(rewind_po, po_id, text(body().get("target_step")))


def arrive(con, po_id, plate, driver, lot):
    """CV4: cấp thẻ cổng, ghi biển số/tài xế, sinh mã lô dán tem tạm; PO sang 'Xe đã cập bến'."""
    if not plate:
        raise ValueError("Cần nhập biển số xe vận chuyển để cấp thẻ cổng")
    po = open_po(con, po_id)
    gp = f"GP-{po_id:04d}"
    lot = lot or po["asn_batch"] or pre_lot(po)
    con.execute("UPDATE pos SET gate_pass=?, plate=?, driver=?, pre_batch=?, plan_status='arrived' WHERE id=?",
                (gp, plate, driver, lot, po_id))
    inbound_workstation.sync_po(con, po_id)
    audit(con, "inbound", "Cấp thẻ cổng & Xe cập bến", po["po_no"], f"Thẻ {gp}, xe {plate} ({driver or 'tài xế'}), tem lô {lot}")
    return {"gate_pass": gp, "pre_batch": lot}


@bp.post("/api/pos/<int:po_id>/arrive")
def api_po_arrive(po_id):
    d = body()
    return run(arrive, po_id, text(d.get("plate")), text(d.get("driver")), text(d.get("pre_batch")))


def as_temp(v):
    """Nhiệt độ đo thực tế từ body; trống = None (không đo)."""
    if v is None or (isinstance(v, str) and not v.strip()):
        return None
    if isinstance(v, bool):
        raise ValueError("Nhiệt độ đo thực tế không hợp lệ")
    try:
        return float(v)
    except (TypeError, ValueError):
        raise ValueError("Nhiệt độ đo thực tế không hợp lệ") from None


@bp.post("/api/pos/<int:po_id>/reject")
def api_po_reject(po_id):
    """CV4: từ chối cả chuyến hàng tại Dock (không nhập kho, lập biên bản RTV), xem core.do_reject_po."""
    d = body()
    try:
        temp = as_temp(d.get("measured_temp"))
    except ValueError as e:
        return bad(str(e))
    why, note = text(d.get("reason")), text(d.get("note"))
    why = f"{why} — {note}" if why and note else why
    return run(do_reject_po, po_id, why, temp, text(d.get("plate")), text(d.get("driver")))


@bp.post("/api/pos/<int:po_id>/reconcile")
def api_po_reconcile(po_id):
    """Đối chiếu chuẩn Phiếu Mua Hàng (PO) với hàng thực giao tại Dock:
    - Khớp 100% -> thông báo Hợp lệ & tiếp nhận ngay (lô treo chờ Nhóm 2 bố trí kệ).
    - Lệch bất kỳ chỉ tiêu nào -> bật cảnh báo & lưu hồ sơ DCL-... chuyển Nhóm 2 (Lưu kho) ra quyết định."""
    d = body()
    if "qty" not in d and "exp" not in d:
        return bad("Cần nhập thông tin kiểm đếm thực tế để đối chiếu với PO")
    try:
        ok = as_int(d.get("qty") or 0, "Số lượng đạt thực giao")
        dmg = as_int(d.get("dmg") or 0, "Số lượng lỗi/hỏng")
        temp = as_temp(d.get("measured_temp"))
    except ValueError as e:
        return bad(str(e))
    sku_ok = d.get("sku_ok") not in (False, 0, "0", "false", "sai")
    return run(reconcile_po_delivery, po_id, text(d.get("batch_no")), text(d.get("exp")), ok, dmg,
               text(d.get("actual_uom")), sku_ok, temp, text(d.get("note")), text(d.get("plate")), text(d.get("driver")))


@bp.post("/api/pos/<int:po_id>/receive")
def api_po_receive(po_id):
    """Nhóm 1 (Inbound) tiếp nhận hàng tại Dock: tạo lô mới ở trạng thái treo chờ xếp kệ (zone=NULL, bin=NULL)
    để bàn giao sang Nhóm 2 (Lưu kho) bố trí ô kệ (xem core.do_receive, core.do_putaway).
    Body: {batch_no, exp, qty, dmg, measured_temp?, dmg_reason?}."""
    d = body()
    if d.get("loc") or d.get("zone"):
        return bad("Nhóm 1 (Nhập hàng) chỉ tiếp nhận tại Dock; việc bố trí vị trí kệ thuộc Nhóm 2 (Lưu kho)")
    try:
        ok, dmg = as_int(d.get("qty") or 0, "Số lượng đạt"), as_int(d.get("dmg") or 0, "Số lượng hỏng")
        temp = as_temp(d.get("measured_temp"))
    except ValueError as e:
        return bad(str(e))
    # run() khóa trước khi kiểm PO, nên bấm đúp không nhận 1 PO 2 lần
    return run(do_receive, po_id, text(d.get("batch_no")), text(d.get("exp")), ok, dmg,
               temp, text(d.get("dmg_reason")))
