"""Nghiệp vụ lõi dùng chung: FEFO, xuất kho, cảnh báo, tính KPI.

Đây là "bộ não" của kho. Các feature chỉ gọi lại các hàm ở đây,
nhờ vậy quy tắc (vd không cho tồn âm) nằm 1 chỗ duy nhất.
"""
import json
import sqlite3
import time
from datetime import date

from flask import g, has_request_context

from . import inbound_workstation
from .db import NEAR, as_day, bad, day, db, lock, log, now, rows, today


# ---------- Thời gian, người thao tác, nhật ký & phối hợp ----------
def now_iso():
    """Thời điểm hiện tại dạng ISO 'YYYY-MM-DDTHH:MM:SS'."""
    return now().isoformat(timespec="seconds")


def actor():
    """Trả về (username, name, role) của người đang đăng nhập hoặc hệ thống."""
    if has_request_context() and getattr(g, "user", None):
        u = g.user
        return u["username"], u["name"], u["role"]
    return "system", "Hệ thống", "admin"


def audit(con, module, action, ref_no="", detail=""):
    """Ghi 1 dòng lịch sử thao tác liên phòng ban (Audit Trail)."""
    un, nm, rl = actor()
    con.execute(
        """INSERT INTO audit_logs (ts, username, user_name, role, module, action, ref_no, detail)
           VALUES (?,?,?,?,?,?,?,?)""",
        (now_iso(), un, nm, rl, module, action, ref_no or "", detail or ""),
    )


def notify_team(con, channel, body, ref_no=""):
    """Gửi tin nhắn phối hợp vào phòng chat nội bộ theo kênh bộ phận."""
    un, nm, rl = actor()
    con.execute(
        """INSERT INTO team_messages (ts, sender_user, sender_name, sender_role, channel, ref_no, body)
           VALUES (?,?,?,?,?,?,?)""",
        (now_iso(), un, nm, rl, channel, ref_no or "", body),
    )


def shelf_pct(exp_str, shelf_days):
    """Phần trăm hạn sử dụng còn lại so với vòng đời chuẩn của SKU."""
    left = (date.fromisoformat(exp_str) - today()).days
    if not shelf_days or shelf_days <= 0:
        return 100.0 if left >= 0 else 0.0
    return round(min(100.0, left / shelf_days * 100), 1)


# ---------- Vị trí / sức chứa ----------
def zone_used(con, code):
    """Tổng số lượng đang nằm trong 1 khu kho."""
    return con.execute("SELECT COALESCE(SUM(qty),0) FROM batches WHERE zone=?", (code,)).fetchone()[0]


def zone_bins(z):
    """Số ô chứa của khu = số dãy kệ x số ô mỗi dãy x số tầng (z là dict hoặc Row)."""
    return z["racks"] * z["bays"] * z["levels"]


def free_bin(con, code):
    """Tìm ô trống đầu tiên trong khu (ô đang có lô qty>0 là bận); None nếu khu hết ô."""
    z = con.execute("SELECT racks, bays, levels FROM zones WHERE code=?", (code,)).fetchone()
    if not z:
        return None
    used = {r[0] for r in con.execute("SELECT bin FROM batches WHERE zone=? AND qty>0", (code,))}
    return next((i for i in range(1, zone_bins(z) + 1) if i not in used), None)


def zone_status(con):
    """Mọi khu kèm used (số thùng đang chứa), pct (% sức chứa) và bins (số ô).
    Nơi DUY NHẤT tính % lấp đầy: Dashboard, Sơ đồ kho, Phân tích, cảnh báo và Kvis đều gọi hàm này."""
    zs = rows(con, "SELECT * FROM zones")
    for z in zs:
        z["used"] = zone_used(con, z["code"])
        z["pct"] = round(z["used"] / z["cap"] * 100, 1) if z["cap"] else 0
        z["bins"] = zone_bins(z)
    return zs


def pick_zone(con, storage, qty, code=None):
    """Chọn chỗ cất lô mới: khu đúng loại kho (dry/chilled/frozen/cosmetics), còn đủ sức chứa, còn ô trống.
    Có nhiều khu hợp lệ (vd DRY và DRY2) thì chọn khu còn trống nhiều thùng nhất để chia đều tải.
    code: khu người dùng chỉ định (bỏ trống = tự chọn). Trả về (khu, số ô); không khu nào nhận được thì ValueError."""
    zs = [z for z in zone_status(con) if z["storage"] == storage and (not code or z["code"] == code)]
    if not zs:
        raise ValueError(f"Khu {code} không có hoặc không chứa được loại hàng này" if code
                         else "Chưa có khu nào chứa được loại hàng này")
    why = []
    for z in sorted(zs, key=lambda z: (z["used"] - z["cap"], z["code"])):   # còn trống nhiều nhất xếp trước
        if z["used"] + qty > z["cap"]:
            why.append(f"{z['name']} không đủ sức chứa cho {qty} thùng")
            continue
        b = free_bin(con, z["code"])
        if b is None:
            why.append(f"{z['name']} đã hết ô trống")
            continue
        return z, b
    raise ValueError("; ".join(why))


def place_at(con, storage, qty, code, b):
    """Ô người nhận chọn (vd ô Slotting gợi ý): khu phải đúng loại kho, đủ sức chứa, ô có thật và đang trống."""
    z = next((z for z in zone_status(con) if z["code"] == code), None)
    if not z or z["storage"] != storage:
        raise ValueError(f"Khu {code} không có hoặc không chứa được loại hàng này")
    if z["used"] + qty > z["cap"]:
        raise ValueError(f"{z['name']} không đủ sức chứa cho {qty} thùng")
    if not 1 <= b <= z["bins"]:
        raise ValueError(f"Ô {b} không có trong {z['name']} (1..{z['bins']})")
    busy = con.execute("SELECT batch_no FROM batches WHERE zone=? AND bin=? AND qty>0", (code, b)).fetchone()
    if busy:
        raise ValueError(f"Ô {code}-{b:02d} đang chứa lô {busy['batch_no']}, hãy chọn ô khác")
    return z, b


def po_flag(storage, shelf):
    """Cờ ưu tiên của PO: hàng mát/đông hoặc hạn dùng ngắn (<= 45 ngày) là Cờ Đỏ ('urgent')."""
    return "urgent" if storage in ("chilled", "frozen") or (shelf or 180) <= 45 else "standard"


def check_temp(storage, t):
    """Nhiệt độ đo ở thùng xe lúc nhận (None = không đo). Hàng đông phải <= -15°C, hàng mát 0..10°C;
    ngoài ngưỡng thì không nhận vào kho, phải lập biên bản từ chối tại Dock."""
    if t is None:
        return
    if storage == "frozen" and t > -15:
        raise ValueError(f"Nhiệt độ thùng xe đông lạnh đo được {t:g}°C (yêu cầu ≤ -18°C), hãy dùng nút Từ chối tại Dock")
    if storage == "chilled" and not (0 <= t <= 10):
        raise ValueError(f"Nhiệt độ hàng mát đo được {t:g}°C (chuẩn 2–8°C), hãy dùng nút Từ chối tại Dock")


def next_rej(con):
    """Số biên bản từ chối kế tiếp RTV-xxx (gọi trong transaction đã lock)."""
    return f"RTV-{con.execute('SELECT COUNT(*) FROM dock_rejections').fetchone()[0] + 1:03d}"


def add_rejection(con, po, kind, rej, ok, why, temp, plate="", driver=""):
    """Ghi 1 biên bản từ chối/trả hàng NCC tại Dock. kind: full (cả chuyến) | partial (1 phần hàng hỏng). Trả số biên bản."""
    no = next_rej(con)
    con.execute(
        """INSERT INTO dock_rejections
           (rej_no,po_id,po_no,sku,product_name,supplier,kind,qty_rejected,qty_accepted,reason,measured_temp,
            plate,driver,dock,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        (no, po["id"], po["po_no"], po["sku"], po["pname"], po["supplier"], kind, rej, ok, why, temp,
         plate or po["plate"] or "", driver or po["driver"] or "", po["dock"] or "Dock", actor()[0], now_iso()))
    return no


def open_po(con, po_id):
    """PO còn chờ nhận kèm thông tin sản phẩm; PO không có hoặc đã nhận/từ chối thì ValueError."""
    po = con.execute("""SELECT o.*, p.sku, p.name AS pname, p.unit, p.supplier, p.storage, p.shelf, p.qc, p.price, p.pack
                        FROM pos o JOIN products p ON p.id=o.product_id WHERE o.id=?""", (po_id,)).fetchone()
    if not po or po["status"] != "pending":
        raise ValueError("PO không tồn tại hoặc đã nhận/đã từ chối")
    return po


def pending_putaway_qty(con, storage):
    """Tổng số thùng đã tiếp nhận tại Dock nhưng đang treo chờ Nhóm 2 bố trí lên kệ của cùng loại bảo quản."""
    return con.execute("""SELECT COALESCE(SUM(b.qty),0) FROM batches b JOIN products p ON p.id=b.product_id
                          WHERE b.zone IS NULL AND b.qty>0 AND p.storage=?""", (storage,)).fetchone()[0]


def check_receiving_cap(con, storage, qty):
    """Kiểm tra kho còn đủ sức chứa và ô trống cho loại hàng `storage` (đã trừ phần đang treo chờ Nhóm 2 xếp kệ)."""
    zs = [z for z in zone_status(con) if z["storage"] == storage]
    if not zs:
        raise ValueError("Chưa có khu nào chứa được loại hàng này")
    pend_q = pending_putaway_qty(con, storage)
    pend_n = con.execute("""SELECT COUNT(*) FROM batches b JOIN products p ON p.id=b.product_id
                            WHERE b.zone IS NULL AND b.qty>0 AND p.storage=?""", (storage,)).fetchone()[0]
    why = []
    ok_zone = False
    tot_free_cap = 0
    tot_free_bins = 0
    for z in sorted(zs, key=lambda z: (z["used"] - z["cap"], z["code"])):
        free_cap = max(0, z["cap"] - z["used"])
        used_bins = con.execute("SELECT COUNT(*) FROM batches WHERE zone=? AND qty>0", (z["code"],)).fetchone()[0]
        free_b = max(0, z["bins"] - used_bins)
        tot_free_cap += free_cap
        tot_free_bins += free_b
        if z["used"] + qty > z["cap"]:
            why.append(f"{z['name']} không đủ sức chứa cho {qty} thùng")
            continue
        if free_b <= 0:
            why.append(f"{z['name']} đã hết ô trống")
            continue
        ok_zone = True
    if not ok_zone:
        raise ValueError("; ".join(why))
    if tot_free_cap - pend_q < qty:
        raise ValueError(f"Tổng sức chứa trống khả dụng không đủ cho {qty} thùng (đang có {pend_q} thùng chờ xếp kệ)")
    if tot_free_bins - pend_n <= 0:
        raise ValueError("Các khu phù hợp đã hết ô trống (tính cả các lô đang chờ Nhóm 2 xếp kệ)")


def do_receive(con, po_id, no, exp, ok, dmg, temp=None, why=""):
    """Nhóm 1 (Inbound) tiếp nhận hàng tại Dock cho 1 PO: kiểm nhiệt độ & sức chứa, tạo lô mới ở trạng thái
    TREO CHỜ XẾP KỆ (zone=None, bin=None) và ghi sổ IN để bàn giao sang Nhóm 2 (Lưu kho) bố trí vị trí kệ.
    ok: số thùng đạt, dmg: số thùng hỏng trả ngay tại Dock (tự lập biên bản RTV).
    PO cần QC hoặc SKU có qc=1 trong danh mục thì lô bắt buộc mang trạng thái 'quarantine'."""
    if ok <= 0 or dmg < 0 or not no:
        raise ValueError("Cần số lô và số lượng đạt > 0 (từ chối cả chuyến thì dùng nút Từ chối tại Dock)")
    exp = as_day(exp, "Hạn dùng")
    if exp <= day():
        raise ValueError("Hạn dùng phải sau hôm nay (không nhận hàng hết hạn, hãy lập biên bản Từ chối tại Dock)")
    po = open_po(con, po_id)
    check_temp(po["storage"], temp)
    check_receiving_cap(con, po["storage"], ok)
    q = "quarantine" if po["need_qc"] or po["qc"] else "ok"
    bid = con.execute("INSERT INTO batches (product_id,batch_no,exp,qty,zone,bin,q_status,received_at) VALUES (?,?,?,?,NULL,NULL,?,?)",
                      (po["product_id"], no, exp, ok, q, now_iso())).lastrowid
    con.execute("UPDATE pos SET status='received', plan_status='received', recv=?, dmg=? WHERE id=?", (ok, dmg, po_id))
    inbound_workstation.sync_po(con, po_id)
    log(con, "IN", po["product_id"], no, ok, f"Tiếp nhận {po['po_no']} tại Dock — chờ Lưu kho xếp kệ", bid=bid)
    rej = None
    if dmg > 0:   # hàng móp/hỏng lúc dỡ xe: trả NCC ngay tại Dock
        rej = add_rejection(con, po, "partial", dmg, ok, why or "Hàng móp méo / rách vỡ bao bì lúc dỡ xe", temp)
    audit(con, "inbound", "Nhận hàng tại Dock (Chờ xếp kệ)", po["po_no"],
          f"Tiếp nhận lô {no} ({ok} thùng đạt, {dmg} thùng trả tại Dock{' · ' + rej if rej else ''}), HSD {exp} — bàn giao Nhóm 2 bố trí kệ")
    notify_team(con, "storage",
                f"[Bàn giao xếp kệ] {po['po_no']} vừa tiếp nhận lô {no} ({po['sku']} · {ok} thùng, HSD {exp}) đang treo chờ bố trí kệ. "
                "Nhờ Nhóm 2 (Lưu kho) kiểm tra đề xuất Slotting và xếp vào kệ.", no)
    left = (date.fromisoformat(exp) - today()).days
    if left <= NEAR:   # lô cận date: báo Lưu kho ưu tiên tầng thấp mặt trước và Soạn hàng nắm trước thông tin
        msg = (f"[Cảnh báo cận date] {po['po_no']} vừa nhập lô {no} ({po['sku']} - {ok} thùng) "
               f"chỉ còn {left} ngày hạn. Lưu kho ưu tiên xếp kệ tầng 1 mặt trước, Soạn hàng ưu tiên xuất FEFO.")
        notify_team(con, "storage", msg, no)
        notify_team(con, "picking", msg, no)
    return {"rej_no": rej, "batch_id": bid}


def do_putaway(con, bid, zone=None, b=None, note=""):
    """Nhóm 2 (Lưu kho) quyết định bố trí lô hàng đang treo (zone IS NULL) vào ô kệ chính thức trên kho.
    zone + b: ô kệ Nhóm 2 chọn (theo đề xuất Slotting hoặc đã tinh chỉnh); chỉ có zone hoặc bỏ trống thì tự chọn ô trống."""
    lot = con.execute("""SELECT b.*, p.sku, p.storage FROM batches b JOIN products p ON p.id=b.product_id
                         WHERE b.id=?""", (bid,)).fetchone()
    if not lot or lot["qty"] <= 0:
        raise ValueError("Lô hàng không tồn tại hoặc đã hết")
    if lot["zone"] is not None and lot["bin"] is not None:
        raise ValueError(f"Lô {lot['batch_no']} đã được xếp ở {lot['zone']}-{lot['bin']:02d}; muốn đổi ô hãy dùng Điều chuyển vị trí")
    z, b = place_at(con, lot["storage"], lot["qty"], zone, b) if zone and b else pick_zone(con, lot["storage"], lot["qty"], zone)
    con.execute("UPDATE batches SET zone=?, bin=? WHERE id=?", (z["code"], b, bid))
    loc_code = f"{z['code']}-{b:02d}"
    detail = f"Xếp {lot['qty']} thùng {lot['sku']} vào {loc_code} ({note or 'Theo phương án Slotting Nhóm 2'})"
    audit(con, "storage", "Bố trí lô hàng lên kệ", lot["batch_no"], detail)
    if lot["q_status"] == "ok":
        left = (date.fromisoformat(lot["exp"]) - today()).days
        if left <= NEAR:
            notify_team(con, "picking", f"[Đã lên kệ FEFO] Lô cận date {lot['batch_no']} ({lot['sku']}, còn {left} ngày) đã xếp tại {loc_code}, sẵn sàng soạn FEFO.", lot["batch_no"])
    return {"batch_id": bid, "zone": z["code"], "bin": b, "loc": loc_code}


def do_reject_po(con, po_id, why, temp=None, plate="", driver=""):
    """Từ chối cả chuyến hàng tại Dock: PO thành 'rejected', không nhập kho, lập biên bản RTV cho tài xế chở về."""
    if not why:
        raise ValueError("Cần chọn hoặc nhập lý do từ chối hàng tại Dock")
    po = open_po(con, po_id)
    plate, driver = plate or po["plate"] or "", driver or po["driver"] or ""
    con.execute("""UPDATE pos SET status='rejected', plan_status='rejected', recv=0, dmg=?, reject_reason=?,
                   plate=?, driver=? WHERE id=?""", (po["qty"], why, plate or None, driver or None, po_id))
    inbound_workstation.sync_po(con, po_id)
    rej = add_rejection(con, po, "full", po["qty"], 0, why, temp, plate, driver)
    t = f", nhiệt đo {temp:g}°C" if temp is not None else ""
    audit(con, "inbound", "Từ chối toàn bộ tại Dock", po["po_no"],
          f"Biên bản {rej}: trả toàn bộ {po['qty']} thùng {po['sku']} cho {po['supplier']}{t}. Lý do: {why}")
    notify_team(con, "admin", f"[Từ chối tại Dock · {rej}] {po['po_no']} ({po['sku']} x{po['qty']}) bị từ chối nhận: {why}", rej)
    notify_team(con, "storage", f"[Giải phóng kệ · {rej}] {po['po_no']} đã bị từ chối tại Dock, không nhập vào kho.", rej)
    return {"rej_no": rej}


def evaluate_po_match(po, batch_no, exp, actual_qty, dmg_qty=0, actual_uom="", sku_ok=True, measured_temp=None):
    """Đối chiếu 2 bên giữa Chuẩn Phiếu Mua Hàng (PO do Bộ phận Mua hàng gửi) và Thực tế Nhà cung cấp giao tại Dock."""
    po_uom = (po["unit"] or "thùng").strip()
    act_uom = (actual_uom or po_uom).strip()
    price = po["price"] or 0
    mismatches = []

    if not sku_ok:
        mismatches.append({
            "field": "sku", "label": "Mã SKU & Quy cách hàng hóa",
            "po_val": f"{po['sku']} — {po['pname']}", "actual_val": "Sai mã SKU / Sai quy cách bao bì",
            "diff_txt": "Không khớp mã hàng hoặc quy cách trên PO",
        })
    if act_uom.lower() != po_uom.lower():
        mismatches.append({
            "field": "uom", "label": "Đơn vị tính (ĐVT)",
            "po_val": po_uom, "actual_val": act_uom,
            "diff_txt": f"Sai đơn vị tính: giao '{act_uom}' ≠ PO đặt '{po_uom}'",
        })
    diff_q = actual_qty - po["qty"]
    if diff_q != 0:
        mismatches.append({
            "field": "qty", "label": "Số lượng hàng đạt chuẩn",
            "po_val": f"{po['qty']} {po_uom}", "actual_val": f"{actual_qty} {act_uom}",
            "diff_txt": f"Giao thiếu {-diff_q} {po_uom} so với PO" if diff_q < 0 else f"Giao dư +{diff_q} {po_uom} vượt PO",
        })
    if dmg_qty > 0:
        mismatches.append({
            "field": "dmg", "label": "Tình trạng bao bì / Hàng lỗi",
            "po_val": f"0 {po_uom} lỗi", "actual_val": f"{dmg_qty} {act_uom} lỗi/móp vỡ",
            "diff_txt": f"Phát hiện {dmg_qty} {po_uom} móp méo / hư hỏng tại Dock",
        })
    if exp <= day():
        mismatches.append({
            "field": "exp", "label": "Hạn sử dụng thực tế",
            "po_val": po["asn_exp"] or f"> {day()}", "actual_val": exp,
            "diff_txt": f"Hàng đã quá hạn hoặc chạm ngày hết hạn ({exp})",
        })
    elif po["asn_exp"] and exp < po["asn_exp"]:
        mismatches.append({
            "field": "exp", "label": "Hạn sử dụng cam kết PO/ASN",
            "po_val": po["asn_exp"], "actual_val": exp,
            "diff_txt": f"HSD thực tế ({exp}) ngắn hơn cam kết PO/ASN ({po['asn_exp']})",
        })
    if measured_temp is not None:
        if po["storage"] == "frozen" and measured_temp > -15:
            mismatches.append({
                "field": "temp", "label": "Nhiệt độ chuỗi lạnh (Đông lạnh)",
                "po_val": "≤ -18°C", "actual_val": f"{measured_temp:g}°C",
                "diff_txt": f"Nhiệt độ thùng xe {measured_temp:g}°C vượt ngưỡng đông lạnh",
            })
        elif po["storage"] == "chilled" and not (0 <= measured_temp <= 10):
            mismatches.append({
                "field": "temp", "label": "Nhiệt độ chuỗi lạnh (Hàng mát)",
                "po_val": "2..8°C", "actual_val": f"{measured_temp:g}°C",
                "diff_txt": f"Nhiệt độ hàng mát {measured_temp:g}°C nằm ngoài ngưỡng cho phép",
            })
    return {
        "all_match": len(mismatches) == 0,
        "mismatches": mismatches,
        "po_amount": po["qty"] * price,
        "actual_amount": actual_qty * price,
        "diff_amount": (actual_qty - po["qty"]) * price,
    }


def reconcile_po_delivery(con, po_id, batch_no, exp, actual_qty, dmg_qty=0, actual_uom="",
                          sku_ok=True, measured_temp=None, note="", plate="", driver=""):
    """Nhóm 1 (Inbound) đối chiếu hàng giao thực tế với chuẩn Phiếu Mua Hàng (PO) của Bộ phận Mua hàng:
    - Trùng khớp 100%: hệ thống xác nhận Hợp lệ và thực hiện tiếp nhận ngay (treo chờ Nhóm 2 xếp kệ).
    - Bất kỳ chỉ tiêu nào không trùng khớp: hệ thống cảnh báo, KHÔNG tự nhập kho mà lập Hồ sơ Đối chiếu Lệch (DCL-...)
      chuyển sang Nhóm 2 (Lưu kho & Kiểm soát tồn kho) ra quyết định cuối cùng."""
    po = open_po(con, po_id)
    if po["plan_status"] == "discrepancy":
        raise ValueError("PO này đang treo cảnh báo lệch đối chiếu, chờ Nhóm 2 (Lưu kho) ra quyết định xử lý")
    batch_no = (batch_no or po["pre_batch"] or po["asn_batch"] or "").strip()
    if not batch_no:
        raise ValueError("Cần nhập số lô trên kiện hàng thực tế")
    exp = as_day(exp, "Hạn sử dụng thực tế")
    if actual_qty < 0 or dmg_qty < 0:
        raise ValueError("Số lượng kiểm đếm thực tế không được âm")
    if actual_qty == 0 and dmg_qty == 0 and sku_ok:
        raise ValueError("Cần nhập số lượng thực giao (hoặc đánh dấu sai mã / hàng lỗi)")

    ev = evaluate_po_match(po, batch_no, exp, actual_qty, dmg_qty, actual_uom, sku_ok, measured_temp)
    if ev["all_match"]:
        res = do_receive(con, po_id, batch_no, exp, actual_qty, 0, measured_temp, "")
        audit(con, "inbound", "Đối chiếu PO hợp lệ 100%", po["po_no"],
              f"Khớp hoàn toàn chuẩn PO ({actual_qty}/{po['qty']} {po['unit']}, lô {batch_no}, HSD {exp})")
        return {
            "matched": True,
            "message": f"Đối chiếu HỢP LỆ 100% với Phiếu Mua Hàng {po['po_no']} — Đã tiếp nhận & chuyển Nhóm 2 xếp kệ",
            **res,
        }

    un, nm, _ = actor()
    ts = now_iso()
    cnt = con.execute("SELECT COUNT(*) FROM po_discrepancies").fetchone()[0]
    disc_no = f"DCL-{day().replace('-', '')}-{cnt + 1:02d}"
    po_uom = (po["unit"] or "thùng").strip()
    act_uom = (actual_uom or po_uom).strip()
    did = con.execute(
        """INSERT INTO po_discrepancies
           (disc_no,po_id,po_no,product_id,sku,product_name,supplier,storage,unit_price,po_qty,actual_qty,dmg_qty,
            po_uom,actual_uom,sku_ok,po_exp,actual_exp,batch_no,measured_temp,plate,driver,mismatches_json,inbound_note,
            status,reported_by,reported_name,created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?)""",
        (disc_no, po["id"], po["po_no"], po["product_id"], po["sku"], po["pname"], po["supplier"] or "", po["storage"],
         po["price"] or 0, po["qty"], actual_qty, dmg_qty, po_uom, act_uom, 1 if sku_ok else 0, po["asn_exp"], exp,
         batch_no, measured_temp, plate or po["plate"] or "", driver or po["driver"] or "",
         json.dumps(ev["mismatches"], ensure_ascii=False), (note or "").strip(), un, nm, ts),
    ).lastrowid
    con.execute("UPDATE pos SET plan_status='discrepancy', plate=COALESCE(NULLIF(?,''), plate), driver=COALESCE(NULLIF(?,''), driver) WHERE id=?",
                (plate, driver, po_id))
    summary = "; ".join(m["diff_txt"] for m in ev["mismatches"])
    audit(con, "inbound", "Cảnh báo lệch đối chiếu PO → Chuyển Nhóm 2", disc_no, f"{po['po_no']} ({po['sku']}): {summary}")
    msg = (f"[Cảnh báo lệch đối chiếu PO · {disc_no}] {po['po_no']} ({po['sku']}) giao thực tế KHÔNG KHỚP Phiếu Mua Hàng: "
           f"{summary}. Hàng đang giữ tại Dock chờ Nhóm 2 (Lưu kho) mở bảng đối chiếu 2 bên và ra quyết định!")
    notify_team(con, "storage", msg, disc_no)
    notify_team(con, "admin", msg, disc_no)
    return {
        "matched": False, "disc_id": did, "disc_no": disc_no, "mismatches": ev["mismatches"],
        "message": f"Cảnh báo {len(ev['mismatches'])} điểm lệch so với PO — Đã lập {disc_no} chuyển Nhóm 2 ra quyết định",
    }


def resolve_po_discrepancy(con, did, decision, final_qty=None, note=""):
    """Nhóm 2 (Lưu kho & Kiểm soát tồn kho) thẩm định bảng đối chiếu 2 bên và ra quyết định cuối cùng cho lô lệch PO:
    - accept_actual: Chấp nhận nhập theo số thực đạt (nhận 1 phần / chấp nhận lệch), báo chênh lệch về Mua hàng.
    - accept_quarantine: Nhận tạm vào Khu Cách ly QC (khóa xuất) chờ làm việc với Bộ phận Mua hàng & NCC.
    - reject_all: Từ chối nhận toàn bộ chuyến hàng lệch, lập biên bản RTV trả hàng NCC."""
    if decision not in ("accept_actual", "accept_quarantine", "reject_all"):
        raise ValueError("Quyết định xử lý lệch PO không hợp lệ (accept_actual / accept_quarantine / reject_all)")
    disc = con.execute("SELECT * FROM po_discrepancies WHERE id=?", (did,)).fetchone()
    if not disc or disc["status"] != "pending":
        raise ValueError("Hồ sơ đối chiếu lệch không tồn tại hoặc đã được xử lý")
    po = open_po(con, disc["po_id"])
    un, nm, _ = actor()
    ts = now_iso()
    dec_note = (note or "").strip()

    if decision == "reject_all":
        mismatches = json.loads(disc["mismatches_json"] or "[]")
        why = dec_note or ("Nhóm 2 từ chối do lệch chuẩn PO: " + "; ".join(m["diff_txt"] for m in mismatches))
        r_rej = do_reject_po(con, po["id"], why, disc["measured_temp"], disc["plate"] or "", disc["driver"] or "")
        con.execute("""UPDATE po_discrepancies SET status='rejected', decision_note=?, decided_by=?, decided_name=?, decided_at=?
                       WHERE id=?""", (why, un, nm, ts, did))
        audit(con, "storage", "Nhóm 2 quyết định Từ chối lô lệch PO", disc["disc_no"],
              f"{po['po_no']} → Lập {r_rej['rej_no']} trả toàn bộ hàng NCC ({why})")
        notify_team(con, "inbound", f"[Quyết định Nhóm 2 · {disc['disc_no']}] Từ chối toàn bộ {po['po_no']}, lập {r_rej['rej_no']} cho xe chở về.", disc["disc_no"])
        return {"disc_no": disc["disc_no"], "status": "rejected", "rej_no": r_rej["rej_no"]}

    ok_qty = disc["actual_qty"] if final_qty is None else final_qty
    if ok_qty <= 0:
        raise ValueError("Số lượng chấp nhận nhập phải lớn hơn 0 (muốn trả hết cả chuyến hãy chọn Từ chối nhận toàn bộ)")
    if decision == "accept_actual" and disc["actual_exp"] <= day():
        raise ValueError("Lô hàng đã hết hạn sử dụng — không được nhận vào tồn thường, hãy chọn Từ chối trả NCC hoặc Nhận vào Khu Cách ly")
    if decision == "accept_actual":
        check_temp(po["storage"], disc["measured_temp"])
    check_receiving_cap(con, po["storage"], ok_qty)

    q_st = "quarantine" if (decision == "accept_quarantine" or po["need_qc"] or po["qc"] or not disc["sku_ok"]) else "ok"
    bid = con.execute("INSERT INTO batches (product_id,batch_no,exp,qty,zone,bin,q_status,received_at) VALUES (?,?,?,?,NULL,NULL,?,?)",
                      (po["product_id"], disc["batch_no"], disc["actual_exp"], ok_qty, q_st, ts)).lastrowid
    con.execute("UPDATE pos SET status='received', plan_status='received', recv=?, dmg=? WHERE id=?",
                (ok_qty, disc["dmg_qty"], po["id"]))
    log(con, "IN", po["product_id"], disc["batch_no"], ok_qty,
        f"Tiếp nhận {po['po_no']} theo quyết định lệch {disc['disc_no']} của Nhóm 2 — chờ xếp kệ", bid=bid)
    rej = None
    if disc["dmg_qty"] > 0:
        rej = add_rejection(con, po, "partial", disc["dmg_qty"], ok_qty,
                            dec_note or f"Trả phần hàng lỗi theo đối chiếu lệch {disc['disc_no']}",
                            disc["measured_temp"], disc["plate"] or "", disc["driver"] or "")
    new_st = "quarantined" if decision == "accept_quarantine" else "accepted"
    con.execute("""UPDATE po_discrepancies SET status=?, actual_qty=?, decision_note=?, decided_by=?, decided_name=?, decided_at=?
                   WHERE id=?""", (new_st, ok_qty, dec_note or "Nhóm 2 chấp nhận nhập theo thực tế", un, nm, ts, did))
    diff_vs_po = ok_qty - disc["po_qty"]
    diff_note = f"lệch {diff_vs_po:+d} so với PO ({disc['po_qty']})" if diff_vs_po != 0 else "đủ SL PO"
    audit(con, "storage", "Nhóm 2 quyết định tiếp nhận lô lệch PO", disc["disc_no"],
          f"{po['po_no']}: nhận {ok_qty} thùng ({diff_note}, trạng thái QC={q_st}{' · ' + rej if rej else ''}) — {dec_note}")
    msg = (f"[Quyết định Nhóm 2 · {disc['disc_no']}] {nm} đã quyết định {'nhận vào Cách ly QC' if new_st == 'quarantined' else 'chấp nhận thực nhập'} "
           f"{ok_qty}/{disc['po_qty']} thùng cho {po['po_no']} ({diff_note}). Đề nghị thông báo Bộ phận Mua hàng đối chiếu công nợ NCC.")
    notify_team(con, "inbound", msg, disc["disc_no"])
    notify_team(con, "admin", msg, disc["disc_no"])
    inbound_workstation.sync_po(con, po["id"])
    return {"disc_no": disc["disc_no"], "status": new_st, "batch_id": bid, "rej_no": rej}


def list_po_discrepancies(con):
    """Danh sách biên bản đối chiếu lệch PO kèm chi tiết các cột không khớp."""
    items = rows(con, "SELECT * FROM po_discrepancies ORDER BY CASE WHEN status='pending' THEN 0 ELSE 1 END, id DESC LIMIT 60")
    for r in items:
        try:
            r["mismatches"] = json.loads(r["mismatches_json"] or "[]")
        except ValueError:
            r["mismatches"] = []
        r["po_amount"] = (r["po_qty"] or 0) * (r["unit_price"] or 0)
        r["actual_amount"] = (r["actual_qty"] or 0) * (r["unit_price"] or 0)
        r["diff_amount"] = r["actual_amount"] - r["po_amount"]
        r["diff_qty"] = (r["actual_qty"] or 0) - (r["po_qty"] or 0)
    return items


# ---------- FEFO & xuất kho ----------
def do_pick(con, so_id):
    """FEFO (First Expired, First Out): giữ hàng cho đơn, ưu tiên lô hết hạn sớm nhất.

    Bỏ qua lô đã hết hạn. Một đơn có thể chia ra nhiều lô. Thiếu hàng thì từ chối cả đơn.
    """
    so = con.execute("SELECT * FROM sos WHERE id=?", (so_id,)).fetchone()
    if not so or so["status"] != "new":
        raise ValueError("Đơn không tồn tại hoặc đã được soạn")
    bs = rows(con, """SELECT id, batch_no, qty - reserved AS av FROM batches
                      WHERE product_id=? AND exp>=? AND qty-reserved>0 AND q_status='ok' AND locked=0
                        AND zone IS NOT NULL AND bin IS NOT NULL
                      ORDER BY exp, id""",
              (so["product_id"], day()))
    need, have = so["qty"], sum(b["av"] for b in bs)
    if have < need:
        raise ValueError(f"Không đủ hàng khả dụng: cần {need}, chỉ có {have} (đã loại lô hết hạn/cách ly)")
    picked = []
    for b in bs:
        if need == 0:
            break
        take = min(need, b["av"])
        con.execute("UPDATE batches SET reserved=reserved+? WHERE id=?", (take, b["id"]))
        con.execute("INSERT INTO picks (so_id,batch_id,qty,picked_qty) VALUES (?,?,?,?)", (so_id, b["id"], take, take))
        picked.append(f"{b['batch_no']}({take})")
        need -= take
    ts = now_iso()
    con.execute(
        """UPDATE sos SET status='picked', pack_status='waiting_pack',
           pick_started_at=COALESCE(pick_started_at, ?), staged_at=?, audit_status='pending' WHERE id=?""",
        (ts, ts, so_id),
    )
    audit(con, "picking", "Soạn hàng FEFO", so["so_no"], f"Đã giữ {so['qty']} thùng cho {so['customer']}: {', '.join(picked)}")


def release(con, so_id):
    """Trả hàng đơn đang giữ về lô (reserved giảm) và đánh dấu các dòng picks là đã trả (released=1).
    Giữ bất biến: reserved của 1 lô = tổng picks còn hiệu lực (released=0) của các đơn 'picked'."""
    for pk in rows(con, "SELECT batch_id, qty FROM picks WHERE so_id=? AND released=0", (so_id,)):
        con.execute("UPDATE batches SET reserved=reserved-? WHERE id=?", (pk["qty"], pk["batch_id"]))
    con.execute("UPDATE picks SET released=1 WHERE so_id=? AND released=0", (so_id,))


def do_unpick(con, so_id):
    """Bỏ phần đã soạn để soạn lại theo FEFO (vd lô hết hạn trước khi kịp xuất): trả hàng giữ, đơn về 'new'."""
    so = con.execute("SELECT status FROM sos WHERE id=?", (so_id,)).fetchone()
    if not so or so["status"] != "picked":
        raise ValueError("Chỉ soạn lại được đơn đã soạn và chưa xuất kho")
    release(con, so_id)
    # đơn về 'new' thì phải đối chiếu 3 chiều lại từ đầu, và rời chuyến xe đã ghép (nếu có)
    con.execute(
        """UPDATE sos SET status='new', pack_status='waiting_pick', pick_list_id=NULL, tote_code=NULL,
           pack_material=NULL, pack_weight_kg=NULL, tracking_code=NULL, pick_started_at=NULL, packed_at=NULL,
           audit_status='pending', trip_id=NULL, staged_at=NULL WHERE id=?""",
        (so_id,),
    )


def do_cancel(con, so_id):
    """Hủy đơn chưa xuất kho: đơn đã soạn thì trả hàng giữ về lô trước. Đơn đã xuất kho không hủy được."""
    so = con.execute("SELECT status FROM sos WHERE id=?", (so_id,)).fetchone()
    if not so or so["status"] not in ("new", "picked"):
        raise ValueError("Chỉ hủy được đơn chưa xuất kho")
    release(con, so_id)
    con.execute("UPDATE sos SET status='cancelled', pack_status='waiting_pick', pick_list_id=NULL, trip_id=NULL WHERE id=?", (so_id,))


def do_ship(con, so_id, plate):
    """Xuất kho: kiểm tra xe phù hợp, trừ tồn thật (On Hand) và ghi sổ."""
    so = con.execute("SELECT s.*, p.storage FROM sos s JOIN products p ON p.id=s.product_id WHERE s.id=?",
                     (so_id,)).fetchone()
    v = con.execute("SELECT * FROM vehicles WHERE plate=?", (plate,)).fetchone()
    if not so or so["status"] != "picked":
        raise ValueError("Đơn chưa được soạn hàng")
    if not v:
        raise ValueError("Chưa chọn xe")
    if so["storage"] in ("chilled", "frozen") and v["kind"] != "cold":
        raise ValueError("Cảnh báo xếp hàng: hàng mát/đông lạnh phải đi xe lạnh")
    pks = rows(con, """SELECT p.*, b.batch_no, b.exp FROM picks p JOIN batches b ON b.id=p.batch_id
                       WHERE so_id=? AND p.released=0""", (so_id,))   # bỏ các lần soạn đã trả lại
    # Lô có thể hết hạn trong lúc đơn nằm chờ xuất (soạn hôm qua, xuất hôm nay) -> chặn, bắt soạn lại theo FEFO
    old = [pk["batch_no"] for pk in pks if pk["exp"] < day()]
    if old:
        raise ValueError(f"Lô {', '.join(old)} đã hết hạn sau khi soạn. Bấm 'Soạn lại' để chọn lô còn hạn theo FEFO")
    for pk in pks:
        con.execute("UPDATE batches SET qty=qty-?, reserved=reserved-? WHERE id=?", (pk["qty"], pk["qty"], pk["batch_id"]))
        log(con, "OUT", so["product_id"], pk["batch_no"], -pk["qty"], f"Xuất cho {so['so_no']}", bid=pk["batch_id"])
    con.execute("UPDATE sos SET status='shipping', plate=?, scanned_qty=? WHERE id=?", (plate, so["qty"], so_id))
    audit(con, "shipping", "Xuất kho lên xe", so["so_no"], f"Xuất {so['qty']} thùng lên xe {plate} giao {so['customer']}")


# ---------- Tồn kho & chỉ số ----------
def stock_by_sku(con):
    """Tồn khả dụng theo sản phẩm (chỉ tính lô đã xếp lên kệ, còn hạn và đạt chất lượng)."""
    return rows(con, """SELECT p.id, p.sku, p.name, p.safety, p.price, p.storage, COALESCE(p.shelf, 180) AS shelf_days,
                               p.weight_kg, COALESCE(p.vol, 0.04) AS vol_m3, p.fragile, p.lead_days,
                               COALESCE(SUM(CASE WHEN b.exp>=? AND b.q_status='ok' AND b.zone IS NOT NULL AND b.bin IS NOT NULL
                                                 THEN b.qty-b.reserved END),0) AS av
                        FROM products p LEFT JOIN batches b ON b.product_id=p.id GROUP BY p.id""", (day(),))


def stock_status(av, safety):
    """Trạng thái tồn: crit (hết hoặc dưới nửa tồn an toàn) | low (dưới tồn an toàn) | ok."""
    if av <= 0 or av < safety / 2:
        return "crit"
    return "low" if av < safety else "ok"


def reorder(con):
    """SKU cần đặt thêm, theo 1 công thức duy nhất (tài liệu Lưu kho CV2, tính ở storage_ai.demand_and_replenishment):
    Inventory Position = khả dụng + PO đang chờ nhận; ROP = nhu cầu/ngày x lead time + SS;
    lượng đặt = Target - Inventory Position, làm tròn 10, chặn bởi sức chứa khu và hạn dùng (qty = 0: PO đang chờ đã đủ bù).
    Chỉ liệt kê SKU chạm ROP trở xuống, khẩn nhất trước. Dùng chung cho Tổng quan, Kvis và trang Tồn kho."""
    from .storage_ai import demand_and_replenishment   # import trong hàm vì storage_ai import core
    return [{"sku": r["sku"], "name": r["name"], "av": r["av"], "safety": r["safety"], "pending": r["incoming"],
             "rop": r["rop"], "qty": r["rec_qty"], "alert": r["alert_lbl"]}
            for r in demand_and_replenishment(con) if r["alert"] != "ok"]


# Dự báo sớm nhiệt độ: tốc độ thay đổi (°C/phút) cảm biến gửi lần gần nhất, theo khu: {khu: (tốc độ, lúc nhận)}.
# Chỉ giữ trong bộ nhớ vì chưa có bảng lịch sử; máy chủ khởi động lại thì có lại ở lần gửi kế tiếp (ADR-021).
TREND = {}
SOON = 15    # dự kiến ra khỏi ngưỡng trong <= 15 phút thì báo "sắp vượt"
FRESH = 60   # quá 60 giây không nhận số mới (simulator, cảm biến đã tắt) thì bỏ dự báo
# Mất tín hiệu (ADR-024): khu đã có số đo trong lần chạy này mà quá LOST giây không nhận được gì
# thì đưa nhiệt độ về giữa ngưỡng (settle). Khu chưa từng có cảm biến giữ nguyên số trong database.
SEEN = {}    # khu -> lúc nhận số đo gần nhất (time.monotonic)
GONE = set() # khu đã mất tín hiệu và đang dùng giá trị ổn định, tới khi có số đo lại
LOST = 10    # giây


def set_climate(con, reads):
    """Ghi nhiệt độ, độ ẩm mới nhất của từng khu do cảm biến gửi về (cổng ingest, simulator temp_sim).
    reads: [{zone, temp, hum, rate_c_per_min?, ...}], nhiều bản ghi cùng 1 khu thì lấy bản ghi đứng sau cùng.
    rate_c_per_min (tùy chọn): tốc độ tăng/giảm cảm biến tự tính, dùng cho dự báo sớm (soon()).
    1 bản ghi sai -> ValueError và không ghi gì (gọi trong core.run). Cảnh báo nhiệt độ tự bật/tắt
    theo số mới vì get_alerts() so zones.temp với tmin..tmax."""
    codes = {r["code"] for r in rows(con, "SELECT code FROM zones")}
    last = {}
    for i, r in enumerate(reads, 1):
        if not isinstance(r, dict):
            raise ValueError(f"Bản ghi {i} không đúng dạng {{zone, temp, hum}}")
        z = str(r.get("zone") or "").strip().upper()
        if z not in codes:
            raise ValueError(f"Bản ghi {i}: không có khu '{z}'")
        t, h = r.get("temp"), r.get("hum")
        if not all(type(v) in (int, float) for v in (t, h)):   # bỏ chữ, True/False, null
            raise ValueError(f"Bản ghi {i}: thiếu temp/hum hoặc không phải số")
        if not (-60 <= t <= 80 and 0 <= h <= 100):   # NaN cũng rơi vào đây
            raise ValueError(f"Bản ghi {i}: temp {t} / hum {h} nằm ngoài khoảng cảm biến đo được")
        rate = r.get("rate_c_per_min")
        if rate is not None and not (type(rate) in (int, float) and -50 <= rate <= 50):   # chữ, True/False, NaN, vô cực
            raise ValueError(f"Bản ghi {i}: rate_c_per_min {rate!r} không phải số °C/phút hợp lệ")
        last[z] = (round(t, 1), round(h, 1), rate)
    now = time.monotonic()
    for z, (t, h, rate) in last.items():
        con.execute("UPDATE zones SET temp=?, hum=? WHERE code=?", (t, h, z))
        SEEN[z] = now
        GONE.discard(z)
        if rate is None:
            TREND.pop(z, None)   # lần này cảm biến không gửi tốc độ -> không còn dự báo
        else:
            TREND[z] = (rate, now)


def stale():
    """Các khu đã có cảm biến mà quá LOST giây không nhận được số đo."""
    now = time.monotonic()
    return [z for z, at in list(SEEN.items()) if now - at > LOST]


def settle(con):
    """Khu mất tín hiệu -> nhiệt độ về giữa ngưỡng (tmin + tmax) / 2, bỏ dự báo, ghi nhận vào GONE.
    Gọi trong transaction đã lock(con). Độ ẩm giữ số cuối vì không có ngưỡng độ ẩm."""
    for z in stale():
        con.execute("UPDATE zones SET temp=ROUND((tmin + tmax) / 2.0, 1) WHERE code=?", (z,))
        SEEN.pop(z, None)
        TREND.pop(z, None)
        GONE.add(z)


def settle_now():
    """Gọi ở đầu các API giao diện hỏi định kỳ (/api/climate, /api/alerts, /api/dashboard), ngoài mọi
    transaction khác. Không gọi trong zone_status(): hàm đó chạy cả trong transaction ghi, mở thêm 1 khóa sẽ kẹt."""
    if not stale():
        return
    con = db()
    try:
        with con:
            lock(con)
            settle(con)
    finally:
        con.close()


def climate(con):
    """Nhiệt độ sống từng khu cho ô nhiệt độ ở thanh bên (hỏi mỗi giây).
    state: live = đang nhận số đo, lost = mất tín hiệu (đang dùng giá trị ổn định), none = chưa có cảm biến.
    level: màu hiển thị do máy chủ tính để luật nằm 1 chỗ: bad (ngoài ngưỡng), soon (sắp vượt, xem soon()), lost, ok."""
    out = []
    for z in rows(con, "SELECT code, name, temp, hum, tmin, tmax FROM zones ORDER BY rowid"):
        st = "live" if z["code"] in SEEN else "lost" if z["code"] in GONE else "none"
        tr = TREND.get(z["code"])
        z["rate"] = tr[0] if st == "live" and tr and time.monotonic() - tr[1] <= FRESH else None
        z["level"] = ("lost" if st == "lost" else "bad" if not z["tmin"] <= z["temp"] <= z["tmax"]
                      else "soon" if soon(z) else "ok")
        out.append({**z, "state": st})
    return out


def soon(z):
    """Dự báo khu z sắp ra khỏi ngưỡng: (số phút, ngưỡng sắp chạm, tốc độ) hoặc None.
    Phút tính theo đồng hồ của cảm biến (simulator chạy x60 thì 1 phút ở đây = 1 giây ngoài đời).
    Dùng ngưỡng tmin/tmax của StockOps, không dùng ETA cảm biến tự tính, để ngưỡng chỉ nằm 1 chỗ."""
    tr = TREND.get(z["code"])
    if z["code"] not in SEEN or not tr or time.monotonic() - tr[1] > FRESH or abs(tr[0]) < 0.02:   # < 0.02°C/phút coi như đứng yên
        return None
    rate = tr[0]
    edge = z["tmax"] if rate > 0 else z["tmin"]
    eta = (edge - z["temp"]) / rate
    return (eta, edge, rate) if 0 <= eta <= SOON else None


def get_alerts(con):
    """Quét dữ liệu thật để sinh cảnh báo (không lưu sẵn, luôn khớp hiện trạng).
    key: mã cố định của từng sự cố (vd temp:CHL), giữ nguyên khi con số trong msg đổi,
    để giao diện biết cảnh báo nào đã nổi lên rồi (xem static/js/alerts.js)."""
    out = []
    zs = zone_status(con)
    for z in zs:
        if not z["tmin"] <= z["temp"] <= z["tmax"]:
            out.append({"key": f"temp:{z['code']}", "kind": "temp", "level": "high",
                        "msg": f"{z['name']} đang {z['temp']}°C, ngoài ngưỡng {z['tmin']:g}..{z['tmax']:g}°C"})
        elif s := soon(z):
            eta, edge, rate = s
            up = rate > 0
            out.append({"key": f"soon:{z['code']}", "kind": "soon", "level": "high",
                        "msg": f"{z['name']} đang {z['temp']}°C, {'tăng' if up else 'giảm'} {round(abs(rate), 2):g}°C/phút, "
                               f"dự kiến {'vượt' if up else 'xuống dưới'} {edge:g}°C sau ~{max(1, round(eta))} phút"})
        if z["pct"] >= 85:
            out.append({"key": f"cap:{z['code']}", "kind": "cap", "level": "med", "msg": f"{z['name']} đã lấp đầy {z['pct']:.0f}%"})
    if GONE:
        names = ", ".join(sorted(z["name"] for z in zs if z["code"] in GONE))
        out.append({"key": "signal:SENSOR", "kind": "signal", "level": "med",
                    "msg": f"Mất tín hiệu cảm biến ({names}) hơn {LOST} giây: đang dùng nhiệt độ ổn định giữa ngưỡng"})
    for b in rows(con, """SELECT b.*, p.sku FROM batches b JOIN products p ON p.id=b.product_id
                          WHERE b.qty>0 AND b.exp<=? ORDER BY b.exp""", (day(NEAR),)):
        left = (date.fromisoformat(b["exp"]) - today()).days
        if left < 0:
            out.append({"key": f"expiry:{b['batch_no']}", "kind": "expiry", "level": "high",
                        "msg": f"Lô {b['batch_no']} ({b['sku']}) ĐÃ HẾT HẠN {-left} ngày, còn {b['qty']} thùng"})
        else:
            out.append({"key": f"expiry:{b['batch_no']}", "kind": "expiry", "level": "med",
                        "msg": f"Lô {b['batch_no']} ({b['sku']}) còn {left} ngày hết hạn"})
    for p in stock_by_sku(con):
        if p["av"] == 0:
            out.append({"key": f"stock:{p['sku']}", "kind": "stock", "level": "high", "msg": f"{p['sku']} {p['name']} HẾT HÀNG"})
        elif p["av"] < p["safety"]:
            out.append({"key": f"stock:{p['sku']}", "kind": "stock", "level": "high" if stock_status(p["av"], p["safety"]) == "crit" else "med",
                        "msg": f"{p['sku']} còn {p['av']} thùng khả dụng, dưới tồn an toàn ({p['safety']})"})
    order = {"high": 0, "med": 1, "low": 2}
    return sorted(out, key=lambda a: order[a["level"]])


def get_kpis(con):
    """Các chỉ số chung, dùng cho cả Dashboard và Phân tích."""
    one = lambda sql, a=(): con.execute(sql, a).fetchone()[0] or 0
    total = one("SELECT SUM(qty) FROM batches")
    cap = one("SELECT SUM(cap) FROM zones")
    near = one("SELECT SUM(qty) FROM batches WHERE exp>=? AND exp<=?", (day(), day(NEAR)))
    n_so = one("SELECT COUNT(*) FROM sos WHERE status!='cancelled'")   # đơn đã hủy không tính vào tỉ lệ đáp ứng
    done = one("SELECT COUNT(*) FROM sos WHERE status='delivered'")
    return {
        "value": one("SELECT SUM(b.qty*p.price) FROM batches b JOIN products p ON p.id=b.product_id"),
        "total": total, "cap": cap,
        "cap_pct": round(total / cap * 100, 1) if cap else 0,
        "near_pct": round(near / total * 100, 1) if total else 0,
        "otif": round(one("SELECT COUNT(*) FROM sos WHERE on_time=1") / done * 100, 1) if done else 0,
        "fill": round(one("SELECT COUNT(*) FROM sos WHERE status NOT IN ('new','cancelled')") / n_so * 100, 1) if n_so else 0,
        "po_wait": one("SELECT COUNT(*) FROM pos WHERE status='pending'"),
        "so_open": one("SELECT COUNT(*) FROM sos WHERE status NOT IN ('delivered','cancelled')"),
        "expired_value": one("SELECT SUM(b.qty*p.price) FROM batches b JOIN products p ON p.id=b.product_id WHERE b.exp<?", (day(),)),
    }


# ---------- Tiếp nhận lịch PO, Yêu cầu mua hàng & điều chỉnh tồn ----------
# Các hàm ghi này KHÔNG tự gọi lock(con): nơi gọi (core.run()) giữ khóa, vì BEGIN IMMEDIATE không gọi lồng nhau được.
def create_po(con, pid, qty, eta, asn=None):
    """Tiếp nhận lịch PO chờ nhận (do Bộ phận Mua hàng chuyển sang Kho), tự đánh số PO-xxx và gắn cờ ưu tiên (po_flag).
    asn (tùy chọn): {asn_no, asn_uom, asn_exp, asn_batch, need_qc} nhà cung cấp báo trước."""
    if qty <= 0:
        raise ValueError("Số lượng phải lớn hơn 0")
    p = con.execute("SELECT sku, unit, storage, shelf, qc FROM products WHERE id=?", (pid,)).fetchone()
    if not p:
        raise ValueError("Sản phẩm không tồn tại")
    eta = as_day(eta, "Ngày dự kiến đến")
    a = asn or {}
    exp = as_day(a["asn_exp"], "HSD dự kiến trên ASN") if a.get("asn_exp") else None
    prio = po_flag(p["storage"], p["shelf"])
    no = f"PO-{con.execute('SELECT COUNT(*) FROM pos').fetchone()[0] + 1:03d}"
    con.execute("""INSERT INTO pos (po_no,product_id,qty,eta,asn_no,asn_uom,asn_exp,asn_batch,priority,need_qc)
                   VALUES (?,?,?,?,?,?,?,?,?,?)""",
                (no, pid, qty, eta, a.get("asn_no") or None, a.get("asn_uom") or p["unit"], exp,
                 a.get("asn_batch") or None, prio, 1 if a.get("need_qc") or p["qc"] else 0))   # SKU qc=1 luôn cần QC
    audit(con, "inbound", "Tiếp nhận lịch PO từ Mua hàng", no,
          f"Lịch giao {qty} thùng {p['sku']} ({'Cờ Đỏ' if prio == 'urgent' else 'Cờ Xanh'})")
    return no


def create_purchase_request(con, items, needed_date="", priority="auto", reason="", note=""):
    """Nhóm 2 (Lưu kho) hoặc Quản lý kho lập Phiếu Yêu cầu Đặt hàng gửi Bộ phận Mua hàng (KHÔNG tự tạo đơn PO).
    items: [{product_id, qty, item_note?}, ...] (hỗ trợ lập lẻ 1 mã hoặc gộp nhiều mã thiếu theo ROP/SS).
    Nhân viên Lưu kho lập -> trạng thái 'pending' chờ Quản lý kho duyệt; Quản lý kho lập -> 'approved' ngay."""
    if not isinstance(items, list) or not items:
        raise ValueError("Cần chọn ít nhất 1 mặt hàng để lập phiếu yêu cầu đặt hàng")
    needed = as_day(needed_date or day(2), "Ngày cần hàng về kho")
    if priority not in ("normal", "urgent", "auto", ""):
        raise ValueError("Mức độ ưu tiên không hợp lệ (normal / urgent)")

    from .storage_ai import demand_and_replenishment
    dem_map = {r["product_id"]: r for r in demand_and_replenishment(con)}

    merged = {}
    order_pids = []
    for raw in items:
        if not isinstance(raw, dict):
            raise ValueError("Dòng hàng hóa yêu cầu không hợp lệ")
        pid = raw.get("product_id")
        qty = raw.get("qty")
        if isinstance(pid, bool) or isinstance(qty, bool):
            raise ValueError("Mã sản phẩm và số lượng phải là số nguyên")
        try:
            pid, qty = int(pid), int(qty)
        except (TypeError, ValueError):
            raise ValueError("Mã sản phẩm và số lượng phải là số nguyên") from None
        if pid <= 0 or qty <= 0:
            raise ValueError("Số lượng đề xuất mua của từng mặt hàng phải lớn hơn 0")
        inote = str(raw.get("item_note") or "").strip()
        if pid in merged:
            merged[pid]["qty"] += qty
            if inote and not merged[pid]["item_note"]:
                merged[pid]["item_note"] = inote
        else:
            merged[pid] = {"qty": qty, "item_note": inote}
            order_pids.append(pid)

    prepared = []
    auto_urgent = False
    for pid in order_pids:
        p = con.execute("SELECT * FROM products WHERE id=?", (pid,)).fetchone()
        if not p:
            raise ValueError(f"Sản phẩm #{pid} không tồn tại trong danh mục")
        dm = dem_map.get(pid, {})
        av = dm.get("av", 0)
        inc = dm.get("incoming", 0)
        rop = dm.get("rop", p["safety"])
        if av < p["safety"] or dm.get("alert") in ("crit", "high"):
            auto_urgent = True
        def_note = dm.get("alert_lbl") or ("Dưới tồn an toàn (SS)" if av < p["safety"] else "Bổ sung tồn kho định mức")
        prepared.append({
            "product_id": pid, "sku": p["sku"], "product_name": p["name"], "pack": p["pack"],
            "unit": p["unit"] or "thùng", "supplier": p["supplier"] or "",
            "qty": merged[pid]["qty"], "est_price": p["price"] or 0,
            "cur_av": av, "incoming_qty": inc, "rop": rop, "safety": p["safety"],
            "item_note": merged[pid]["item_note"] or def_note,
        })

    final_prio = ("urgent" if auto_urgent else "normal") if priority in ("auto", "") else priority
    un, nm, rl = actor()
    ts = now_iso()
    cnt = con.execute("SELECT COUNT(*) FROM purchase_requests").fetchone()[0]
    req_no = f"YCMH-{day().replace('-', '')}-{cnt + 1:02d}"
    is_mgr = rl == "admin"
    st = "approved" if is_mgr else "pending"
    def_reason = "Đề xuất bổ sung tồn kho theo dự báo nhu cầu & điểm đặt hàng lại (ROP/SS) chuyển Bộ phận Mua hàng lên đơn PO"

    rid = con.execute(
        """INSERT INTO purchase_requests
           (req_no,status,priority,needed_date,reason,note,created_by,created_name,approved_by,approved_name,approved_at,created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
        (req_no, st, final_prio, needed, (reason or "").strip() or def_reason, (note or "").strip(),
         un, nm, un if is_mgr else None, nm if is_mgr else None, ts if is_mgr else None, ts),
    ).lastrowid

    for it in prepared:
        con.execute(
            """INSERT INTO purchase_request_items
               (req_id,product_id,sku,product_name,pack,unit,supplier,qty,est_price,cur_av,incoming_qty,rop,safety,item_note)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (rid, it["product_id"], it["sku"], it["product_name"], it["pack"], it["unit"], it["supplier"],
             it["qty"], it["est_price"], it["cur_av"], it["incoming_qty"], it["rop"], it["safety"], it["item_note"]),
        )

    tot_qty = sum(x["qty"] for x in prepared)
    sku_sum = ", ".join(f"{x['sku']} ({x['qty']})" for x in prepared[:4]) + ("..." if len(prepared) > 4 else "")
    audit(con, "storage", "Lập phiếu yêu cầu đặt hàng (YCMH)", req_no,
          f"Đề xuất mua {len(prepared)} mã ({tot_qty} thùng: {sku_sum}) chuyển Bộ phận Mua hàng — trạng thái: {st}")
    if not is_mgr:
        notify_team(con, "admin",
                    f"[Chờ duyệt YCMH · {req_no}] {nm} (Lưu kho) vừa lập Phiếu Yêu cầu Đặt hàng gồm {len(prepared)} mã ({tot_qty} thùng) "
                    "gửi Bộ phận Mua hàng. Nhờ Quản lý kho kiểm tra và phê duyệt.", req_no)
    return {"id": rid, "req_no": req_no, "status": st}


def approve_purchase_request(con, rid, reject=False, note=""):
    """Quản lý kho phê duyệt (hoặc từ chối) Phiếu Yêu cầu Đặt hàng để chính thức in/chuyển sang Bộ phận Mua hàng.
    Tuyệt đối KHÔNG tự sinh đơn PO trong kho (Bộ phận Mua hàng chịu trách nhiệm lên PO với NCC)."""
    pr = con.execute("SELECT * FROM purchase_requests WHERE id=?", (rid,)).fetchone()
    if not pr or pr["status"] != "pending":
        raise ValueError("Phiếu yêu cầu đặt hàng không tồn tại hoặc đã được xử lý")
    un, nm, _ = actor()
    ts = now_iso()
    new_st = "rejected" if reject else "approved"
    extra_note = (note or "").strip()
    merged_note = f"{pr['note']} | Phê duyệt: {extra_note}".strip(" |") if extra_note else pr["note"]
    con.execute("UPDATE purchase_requests SET status=?, approved_by=?, approved_name=?, approved_at=?, note=? WHERE id=?",
                (new_st, un, nm, ts, merged_note, rid))
    audit(con, "storage", "Từ chối phiếu yêu cầu đặt hàng" if reject else "Duyệt phiếu yêu cầu đặt hàng (Chuyển Mua hàng)",
          pr["req_no"], extra_note or ("Từ chối đề xuất" if reject else "Đã ký duyệt chuyển giao Bộ phận Mua hàng lập PO"))
    notify_team(con, "storage",
                f"[{'Từ chối' if reject else 'Đã duyệt'} · {pr['req_no']}] Quản lý kho ({nm}) đã "
                f"{'từ chối' if reject else 'ký duyệt'} phiếu yêu cầu đặt hàng"
                f"{' — sẵn sàng in bàn giao Bộ phận Mua hàng.' if not reject else '.'}", pr["req_no"])
    return {"req_no": pr["req_no"], "status": new_st}


def list_purchase_requests(con):
    """Danh sách Phiếu Yêu cầu Đặt hàng kèm chi tiết mặt hàng và tổng tiền dự kiến."""
    prs = rows(con, "SELECT * FROM purchase_requests ORDER BY id DESC LIMIT 50")
    if not prs:
        return []
    ids = [r["id"] for r in prs]
    by_req = {rid: [] for rid in ids}
    for it in rows(con, f"SELECT * FROM purchase_request_items WHERE req_id IN ({','.join('?' * len(ids))}) ORDER BY id", ids):
        it["line_total"] = it["qty"] * it["est_price"]
        by_req[it["req_id"]].append(it)
    for r in prs:
        its = by_req.get(r["id"], [])
        r["items"] = its
        r["item_count"] = len(its)
        r["total_qty"] = sum(x["qty"] for x in its)
        r["total_amount"] = sum(x["line_total"] for x in its)
    return prs


# Kênh khách hàng: % hạn dùng còn lại tối thiểu khi giao (đối chiếu 3 chiều ở Xuất kho) và phút dỡ hàng ước tính
CHANNEL_INFO = {
    "sieuthi": {"name": "Siêu thị lớn", "min_shelf_pct": 65, "unload_min": 38},
    "daily":   {"name": "Đại lý / Nhà hàng", "min_shelf_pct": 50, "unload_min": 22},
    "taphoa":  {"name": "Tạp hóa nhỏ", "min_shelf_pct": 40, "unload_min": 10},
}


def create_so(con, pid, qty, customer, due, opt=None):
    """Tạo đơn bán mới, tự đánh số SO-xxx; trả về số SO. Chưa giữ hàng (giữ hàng ở do_pick).
    opt (tùy chọn): {channel, min_shelf_pct, route_zone, strict}. Kênh, % HSD, tuyến bỏ trống thì lấy theo
    danh mục khách hàng (bảng customers), không có thì theo CHANNEL_INFO. strict=True: chặn ngay nếu
    tồn khả dụng không đủ 100% số lượng."""
    if qty <= 0 or not customer:
        raise ValueError("Cần tên khách hàng và số lượng > 0")
    p = con.execute("SELECT sku FROM products WHERE id=?", (pid,)).fetchone()
    if not p:
        raise ValueError("Sản phẩm không tồn tại")
    due = as_day(due, "Hạn giao")
    o = opt or {}
    if o.get("strict"):
        av = next((x["av"] for x in stock_by_sku(con) if x["id"] == pid), 0)
        if av < qty:
            raise ValueError(f"Chặn ngay từ cổng (Rule 100%): {p['sku']} cần {qty} thùng nhưng khả dụng chỉ có {av} thùng")
    c = con.execute("SELECT * FROM customers WHERE name=?", (customer,)).fetchone()
    ch = o.get("channel") or (c["channel"] if c else "taphoa")
    ch = ch if ch in CHANNEL_INFO else "taphoa"
    pct = o.get("min_shelf_pct") or (c["min_shelf_pct"] if c else CHANNEL_INFO[ch]["min_shelf_pct"])
    if not 0 <= pct <= 100:
        raise ValueError("% hạn dùng tối thiểu phải từ 0 đến 100")
    route = o.get("route_zone") or (c["route_zone"] if c else "Q1")
    prio = o.get("priority") if o.get("priority") in ("express", "same_day", "standard") else ("express" if due <= day() else "standard")
    cutoff = o.get("cutoff_slot") if o.get("cutoff_slot") in ("12:00", "16:00", "20:00") else ("12:00" if prio == "express" else "16:00")
    no = f"SO-{con.execute('SELECT COUNT(*) FROM sos').fetchone()[0] + 1:03d}"
    con.execute(
        "INSERT INTO sos (so_no,customer,product_id,qty,due,channel,min_shelf_pct,route_zone,priority,cutoff_slot) VALUES (?,?,?,?,?,?,?,?,?,?)",
        (no, customer, pid, qty, due, ch, pct, route, prio, cutoff),
    )
    audit(con, "picking", "Tạo đơn bán (SO)", no,
          f"{customer} ({CHANNEL_INFO[ch]['name']}, ≥{pct}% HSD, tuyến {route}): {qty} thùng {p['sku']}")
    return no


def do_adjust(con, bid, delta, note):
    """Điều chỉnh tồn 1 lô (kiểm kê lệch, hàng vỡ, hủy lô); delta âm = giảm.
    Luật: không âm, không thấp hơn phần đã giữ cho đơn, không vượt sức chứa khu."""
    raw_b = con.execute("SELECT id, zone, bin FROM batches WHERE id=?", (bid,)).fetchone()
    if not raw_b or delta == 0:
        raise ValueError("Không có gì để điều chỉnh")
    if raw_b["zone"] is None or raw_b["bin"] is None:
        raise ValueError("Lô hàng đang chờ Nhóm 2 bố trí lên kệ, hãy xếp ô kệ trước khi điều chỉnh tồn")
    b = con.execute("""SELECT b.*, p.sku, z.cap, z.name AS zname FROM batches b JOIN zones z ON z.code=b.zone
                       JOIN products p ON p.id=b.product_id WHERE b.id=?""", (bid,)).fetchone()
    if not b:
        raise ValueError("Không có gì để điều chỉnh")
    if b["locked"]:
        raise ValueError("Lô đang tạm khóa để kiểm kê hoặc điều chuyển, hãy hoàn tất việc đó trước")
    new = b["qty"] + delta
    if new < 0:
        raise ValueError("Không cho phép tồn kho âm")
    if new < b["reserved"]:
        raise ValueError(f"Lô đang giữ {b['reserved']} thùng cho đơn hàng, không giảm thấp hơn được")
    if delta > 0 and zone_used(con, b["zone"]) + delta > b["cap"]:
        raise ValueError(f"{b['zname']} không đủ sức chứa")
    # Lô đã về 0 thì ô của nó đã được coi là trống và có thể đã cấp cho lô khác -> không cho "hồi sinh" vào ô đó
    if b["qty"] == 0 and delta > 0 and con.execute(
            "SELECT 1 FROM batches WHERE zone=? AND bin=? AND qty>0 AND id!=?", (b["zone"], b["bin"], bid)).fetchone():
        raise ValueError(f"Ô {b['zone']}-{b['bin']:02d} đã có lô khác. Lô đã về 0 không tăng lại được, hãy nhận hàng thành lô mới")
    con.execute("UPDATE batches SET qty=? WHERE id=?", (new, bid))
    log(con, "ADJ", b["product_id"], b["batch_no"], delta, note, bid=bid)
    audit(con, "storage", "Điều chỉnh tồn kho", b["batch_no"], f"{b['sku']}: {delta:+d} thùng ({note})")


# ---------- Chất lượng lô, điều chuyển 2 đầu, kiểm kê (Lưu kho CV3, CV4) ----------
QS = ("ok", "hold", "quarantine")   # ok | tạm giữ | cách ly QC; lô khác 'ok' bị loại khỏi FEFO và tồn khả dụng


def set_quality(con, bid, st, note=""):
    """Đổi trạng thái chất lượng 1 lô (sự cố nhiệt độ, chờ QC). Lô đang giữ hàng cho đơn thì không chuyển khỏi 'ok'."""
    if st not in QS:
        raise ValueError("Trạng thái chất lượng không hợp lệ (ok / hold / quarantine)")
    b = con.execute("SELECT b.*, p.sku FROM batches b JOIN products p ON p.id=b.product_id WHERE b.id=?", (bid,)).fetchone()
    if not b:
        raise ValueError("Không tìm thấy lô hàng")
    if st != "ok" and b["reserved"] > 0:
        raise ValueError(f"Lô đang giữ {b['reserved']} thùng cho đơn hàng, không thể chuyển sang {st}")
    con.execute("UPDATE batches SET q_status=? WHERE id=?", (st, bid))
    note = note or f"Chuyển trạng thái lô sang {st}"
    loc_txt = f"{b['zone']}-{b['bin']:02d}" if b["zone"] and b["bin"] else "Chờ xếp kệ"
    audit(con, "storage", "Cập nhật trạng thái QC", b["batch_no"], f"{b['sku']} ({loc_txt}) → {st}: {note}")
    if st != "ok":
        notify_team(con, "picking", f"Lô {b['batch_no']} ({b['sku']}) vừa chuyển sang '{st}', tạm loại khỏi danh sách lấy FEFO.", b["batch_no"])


def start_transfer(con, bid, to_zone, to_bin, note=""):
    """Điều chuyển bước 1 (xuất nguồn): kiểm khu đích đúng loại kho, ô có thật và trống, đủ sức chứa;
    khóa lô (không soạn, không điều chỉnh) cho tới khi xác nhận nhập đích."""
    b = con.execute("SELECT b.*, p.sku, p.storage FROM batches b JOIN products p ON p.id=b.product_id WHERE b.id=?", (bid,)).fetchone()
    if not b or b["qty"] <= 0:
        raise ValueError("Lô hàng không tồn tại hoặc đã hết")
    if b["zone"] is None or b["bin"] is None:
        raise ValueError("Lô hàng đang chờ xếp kệ lần đầu, hãy dùng chức năng Bố trí lên kệ thay vì điều chuyển")
    if b["locked"]:
        raise ValueError("Lô đang khóa kiểm kê hoặc đang điều chuyển")
    z = con.execute("SELECT * FROM zones WHERE code=?", (to_zone,)).fetchone()
    if not z:
        raise ValueError("Khu đích không tồn tại")
    if z["storage"] != b["storage"]:
        raise ValueError(f"Hàng '{b['storage']}' không được chuyển sang {z['name']} ({z['storage']})")
    if not 1 <= to_bin <= zone_bins(z):
        raise ValueError(f"Ô {to_bin} không có trong {z['name']} (1..{zone_bins(z)})")
    if b["zone"] == to_zone and b["bin"] == to_bin:
        raise ValueError("Vị trí đích trùng với vị trí hiện tại")
    if to_zone != b["zone"] and zone_used(con, to_zone) + b["qty"] > z["cap"]:
        raise ValueError(f"{z['name']} không đủ sức chứa cho {b['qty']} thùng")
    busy = con.execute("SELECT batch_no FROM batches WHERE zone=? AND bin=? AND qty>0 AND id!=?", (to_zone, to_bin, bid)).fetchone()
    if busy:
        raise ValueError(f"Ô {to_zone}-{to_bin:02d} đang chứa lô {busy['batch_no']}")
    con.execute("UPDATE batches SET locked=1 WHERE id=?", (bid,))
    con.execute("""INSERT INTO transfers (batch_id,sku,batch_no,from_zone,from_bin,to_zone,to_bin,qty,status,note,created_by,created_at)
                   VALUES (?,?,?,?,?,?,?,?,'in_transit',?,?,?)""",
                (bid, b["sku"], b["batch_no"], b["zone"], b["bin"], to_zone, to_bin, b["qty"],
                 note or "Tối ưu vị trí / Re-slotting", actor()[0], now_iso()))
    audit(con, "storage", "Tạo lệnh điều chuyển (Xuất nguồn)", b["batch_no"],
          f"Chuyển {b['qty']} thùng {b['sku']} từ {b['zone']}-{b['bin']:02d} → {to_zone}-{to_bin:02d} (đang vận chuyển)")


def end_transfer(con, tid, cancel=False):
    """Điều chuyển bước 2: xác nhận nhập đích (đổi vị trí lô) hoặc hủy lệnh; luôn mở khóa lô."""
    tr = con.execute("SELECT * FROM transfers WHERE id=?", (tid,)).fetchone()
    if not tr or tr["status"] != "in_transit":
        raise ValueError("Lệnh điều chuyển không tồn tại hoặc đã xử lý")
    un = actor()[0]
    if cancel:
        con.execute("UPDATE transfers SET status='cancelled', confirmed_by=?, completed_at=? WHERE id=?", (un, now_iso(), tid))
        con.execute("UPDATE batches SET locked=0 WHERE id=?", (tr["batch_id"],))
        audit(con, "storage", "Hủy điều chuyển", tr["batch_no"], f"Hủy lệnh chuyển sang {tr['to_zone']}-{tr['to_bin']:02d}")
        return
    busy = con.execute("SELECT batch_no FROM batches WHERE zone=? AND bin=? AND qty>0 AND id!=?",
                       (tr["to_zone"], tr["to_bin"], tr["batch_id"])).fetchone()
    if busy:
        raise ValueError(f"Ô đích {tr['to_zone']}-{tr['to_bin']:02d} hiện đã bị chiếm bởi {busy['batch_no']}")
    con.execute("UPDATE batches SET zone=?, bin=?, locked=0 WHERE id=?", (tr["to_zone"], tr["to_bin"], tr["batch_id"]))
    con.execute("UPDATE transfers SET status='completed', confirmed_by=?, completed_at=? WHERE id=?", (un, now_iso(), tid))
    b = con.execute("SELECT product_id FROM batches WHERE id=?", (tr["batch_id"],)).fetchone()
    log(con, "ADJ", b["product_id"], tr["batch_no"], 0,
        f"Chuyển vị trí {tr['from_zone']}-{tr['from_bin']:02d} → {tr['to_zone']}-{tr['to_bin']:02d}", bid=tr["batch_id"])
    audit(con, "storage", "Xác nhận nhập đích điều chuyển", tr["batch_no"], f"Hoàn tất chuyển {tr['sku']} vào {tr['to_zone']}-{tr['to_bin']:02d}")


def open_count(con, bid, note=""):
    """Mở đợt kiểm kê 1 lô: chốt số tồn hệ thống (cut-off) và khóa lô để không bị soạn/điều chỉnh khi đang đếm."""
    b = con.execute("SELECT b.*, p.sku FROM batches b JOIN products p ON p.id=b.product_id WHERE b.id=?", (bid,)).fetchone()
    if not b or b["qty"] <= 0:
        raise ValueError("Lô hàng không tồn tại hoặc hết tồn")
    if b["zone"] is None or b["bin"] is None:
        raise ValueError("Lô hàng đang chờ bố trí lên kệ, hãy xếp ô kệ trước khi mở kiểm kê")
    if b["locked"]:
        raise ValueError("Lô này đang được khóa trong một đợt kiểm kê/điều chuyển khác")
    con.execute("UPDATE batches SET locked=1 WHERE id=?", (bid,))
    con.execute("""INSERT INTO cycle_counts (batch_id,zone,bin,sku,batch_no,q_system,status,note,created_by,created_at)
                   VALUES (?,?,?,?,?,?,'open',?,?,?)""",
                (bid, b["zone"], b["bin"], b["sku"], b["batch_no"], b["qty"], note or "Kiểm kê theo điểm rủi ro ABC",
                 actor()[0], now_iso()))
    audit(con, "storage", "Mở đợt kiểm kê (Khóa vị trí)", b["batch_no"], f"Khóa {b['zone']}-{b['bin']:02d} ({b['sku']}, tồn hệ thống {b['qty']})")


def approve_count(con, cid, reject=False):
    """Duyệt (hoặc từ chối) kết quả kiểm kê, luôn mở khóa lô. Duyệt thì cộng/trừ đúng phần LỆCH (variance)
    vào tồn hiện tại qua do_adjust (không ghi đè bằng số đếm): hàng đã soạn trước khi khóa vẫn có thể xuất
    trong lúc đếm, ghi đè sẽ làm tồn sai."""
    c = con.execute("SELECT * FROM cycle_counts WHERE id=?", (cid,)).fetchone()
    if not c or c["status"] not in ("pending_approve", "recount", "open"):
        raise ValueError("Đợt kiểm kê đã đóng")
    un = actor()[0]
    con.execute("UPDATE batches SET locked=0 WHERE id=?", (c["batch_id"],))   # mở trước: do_adjust chặn lô đang khóa
    if reject:
        con.execute("UPDATE cycle_counts SET status='rejected', approved_by=? WHERE id=?", (un, cid))
        audit(con, "storage", "Từ chối điều chỉnh kiểm kê", c["batch_no"], "Giữ nguyên tồn hệ thống và mở khóa vị trí")
        return
    if c["q_physical"] is None:
        raise ValueError("Chưa nhập số lượng đếm thực tế")
    if c["variance"]:
        do_adjust(con, c["batch_id"], c["variance"], f"Duyệt kiểm kê #{cid}: {c['rca_hint'] or ''}".strip())
    con.execute("UPDATE cycle_counts SET status='approved', approved_by=? WHERE id=?", (un, cid))
    audit(con, "storage", "Phê duyệt kiểm kê", c["batch_no"],
          f"Lệch {c['variance']:+d} thùng (đếm {c['q_physical']}, hệ thống lúc chốt {c['q_system']}), cấp duyệt: {c['approval_level']}")


def update_sku_policy(con, pid, safety, lead_days, fefo_days, note=""):
    """Nhóm 2 (Lưu kho) chủ động quyết định điều chỉnh định mức Tồn an toàn (SS), Lead time và Ngưỡng ngày FEFO của 1 SKU."""
    p = con.execute("SELECT * FROM products WHERE id=?", (pid,)).fetchone()
    if not p:
        raise ValueError("Không tìm thấy sản phẩm")
    if safety < 0 or safety > 100000:
        raise ValueError("Định mức tồn an toàn (SS) phải từ 0 đến 100.000 thùng")
    if not (1 <= lead_days <= 90):
        raise ValueError("Thời gian cung ứng (Lead time) phải từ 1 đến 90 ngày")
    if not (1 <= fefo_days <= 365):
        raise ValueError("Ngưỡng cảnh báo cận hạn FEFO phải từ 1 đến 365 ngày")
    old_info = f"SS {p['safety']}→{safety}, Lead {p['lead_days'] or 2}→{lead_days}d, FEFO {p['fefo'] or 45}→{fefo_days}d"
    con.execute("UPDATE products SET safety=?, lead_days=?, fefo=? WHERE id=?", (safety, lead_days, fefo_days, pid))
    audit(con, "storage", "Quyết định điều chỉnh định mức SKU", p["sku"], f"{old_info} ({note or 'Theo phân tích vận hành Nhóm 2'})")
    return {"sku": p["sku"], "safety": safety, "lead_days": lead_days, "fefo": fefo_days}


def bulk_set_quality(con, batch_ids, st, note=""):
    """Nhóm 2 chọn danh sách lô cụ thể để chuyển trạng thái QC (ok | hold | quarantine), không áp đặt mù toàn khu."""
    if not isinstance(batch_ids, list) or not batch_ids:
        raise ValueError("Hãy tích chọn ít nhất 1 lô hàng để cập nhật trạng thái QC")
    if st not in QS:
        raise ValueError("Trạng thái chất lượng không hợp lệ (ok / hold / quarantine)")
    clean_ids = []
    for raw in batch_ids:
        if isinstance(raw, bool):
            raise ValueError("Mã lô không hợp lệ")
        try:
            bid = int(raw)
        except (TypeError, ValueError):
            raise ValueError("Mã lô không hợp lệ") from None
        if bid > 0 and bid not in clean_ids:
            clean_ids.append(bid)
    if not clean_ids:
        raise ValueError("Danh sách lô chọn không hợp lệ")
    for bid in clean_ids:
        set_quality(con, bid, st, note or "Nhóm 2 quyết định cập nhật QC theo đợt kiểm tra")
    return {"updated": len(clean_ids)}


def _write_off_batch(con, bid, qty, note):
    """Trừ tồn xuất hủy cho 1 lô (hỗ trợ cả lô trên kệ qua do_adjust và lô chưa lên kệ nếu có)."""
    b = con.execute("SELECT * FROM batches WHERE id=?", (bid,)).fetchone()
    if not b:
        raise ValueError("Không tìm thấy lô hàng cần xuất hủy")
    if b["zone"] is not None and b["bin"] is not None:
        do_adjust(con, bid, -qty, note)
    else:
        if b["locked"] or b["qty"] - b["reserved"] < qty:
            raise ValueError("Lô đang khóa hoặc không đủ số lượng khả dụng để hủy")
        con.execute("UPDATE batches SET qty=qty-? WHERE id=?", (qty, bid))
        log(con, "ADJ", b["product_id"], b["batch_no"], -qty, note, bid=bid)


def create_slob_decision(con, d):
    """Nhóm 2 (Lưu kho) ra quyết định xử lý lô cận hạn / hết hạn / hàng chậm luân chuyển (CV5):
    - dispose: Lập Phiếu Đề nghị Hủy hàng (Mẫu số 03 - HH), cách ly lô, trình Quản lý kho duyệt xuất hủy (admin lập thì duyệt ngay).
    - promo_push: Chốt phương án ưu tiên xuất FEFO / đề xuất khuyến mãi xả tồn, thông báo liên bộ phận.
    - re_slot_front: Quyết định dời lô cận hạn ra ô kệ mặt trước Tầng 1 để ưu tiên lấy trước."""
    act = str(d.get("action_type") or "").strip()
    if act not in ("dispose", "promo_push", "re_slot_front"):
        raise ValueError("Phương án quyết định không hợp lệ (dispose / promo_push / re_slot_front)")
    reason = str(d.get("reason") or "").strip()
    if not reason:
        raise ValueError("Cần nhập diễn giải lý do / quyết định xử lý của Nhóm 2")

    raw_bid = d.get("batch_id")
    raw_pid = d.get("product_id")
    if isinstance(raw_bid, bool) or isinstance(raw_pid, bool):
        raise ValueError("Mã lô / sản phẩm không hợp lệ")
    try:
        bid = int(raw_bid) if raw_bid not in (None, "") else None
        pid = int(raw_pid) if raw_pid not in (None, "") else None
    except (TypeError, ValueError):
        raise ValueError("Mã lô / sản phẩm không hợp lệ") from None

    multi_dispose = act == "dispose" and isinstance(d.get("items"), list) and len(d.get("items")) > 0
    b = None
    p = None
    if bid:
        b = con.execute("""SELECT b.*, p.sku, p.name AS pname, p.pack, p.unit, p.price
                           FROM batches b JOIN products p ON p.id=b.product_id WHERE b.id=?""", (bid,)).fetchone()
        if not b or b["qty"] <= 0:
            raise ValueError("Lô hàng không tồn tại hoặc đã hết tồn")
        pid = b["product_id"]
    if not multi_dispose:
        if not pid:
            raise ValueError("Cần chọn lô hàng hoặc sản phẩm để ra quyết định xử lý")
        p = con.execute("SELECT * FROM products WHERE id=?", (pid,)).fetchone()
        if not p:
            raise ValueError("Không tìm thấy sản phẩm")

    un, nm, rl = actor()
    ts = now_iso()
    cnt = con.execute("SELECT COUNT(*) FROM slob_decisions").fetchone()[0]
    loc_str = f"{b['zone']}-{b['bin']:02d}" if b and b["zone"] and b["bin"] else ("Chờ xếp kệ" if b else "")

    if act == "dispose":
        raw_items = d.get("items")
        if isinstance(raw_items, list) and raw_items:
            disp_lines = []
            for idx, it in enumerate(raw_items, 1):
                if not isinstance(it, dict):
                    raise ValueError(f"Dòng hủy thứ {idx} không hợp lệ")
                rb = it.get("batch_id")
                rq = it.get("qty")
                if isinstance(rb, bool) or isinstance(rq, bool):
                    raise ValueError("Mã lô và số lượng hủy phải là số nguyên")
                try:
                    ib, iq = int(rb or 0), int(rq or 0)
                except (TypeError, ValueError):
                    raise ValueError("Mã lô và số lượng hủy phải là số nguyên") from None
                lb = con.execute("""SELECT b.*, p.sku, p.name AS pname, p.pack, p.unit, p.price
                                    FROM batches b JOIN products p ON p.id=b.product_id WHERE b.id=?""", (ib,)).fetchone()
                if not lb or lb["qty"] <= 0:
                    raise ValueError(f"Lô hàng #{ib} không tồn tại hoặc đã hết")
                if lb["locked"]:
                    raise ValueError(f"Lô {lb['batch_no']} đang khóa kiểm kê/điều chuyển")
                av_lb = lb["qty"] - lb["reserved"]
                if iq <= 0 or iq > av_lb:
                    raise ValueError(f"Số lượng hủy lô {lb['batch_no']} phải từ 1 đến {av_lb}")
                disp_lines.append((lb, iq))
        else:
            if not b:
                raise ValueError("Cần chọn lô hàng cụ thể để lập Phiếu đề nghị hủy hàng (Mẫu 03 - HH)")
            if b["locked"]:
                raise ValueError("Lô đang khóa kiểm kê hoặc điều chuyển, hãy hoàn tất trước khi lập phiếu hủy")
            raw_q = d.get("qty")
            if isinstance(raw_q, bool):
                raise ValueError("Số lượng hủy không hợp lệ")
            qty = int(raw_q or 0)
            av_lot = b["qty"] - b["reserved"]
            if qty <= 0 or qty > av_lot:
                raise ValueError(f"Số lượng đề nghị hủy phải từ 1 đến {av_lot} thùng (không vượt phần chưa giữ đơn)")
            disp_lines = [(b, qty)]

        causes = str(d.get("cause_tags") or "Hết hạn sử dụng").strip()
        method = str(d.get("method") or "Bàn giao đơn vị xử lý rác thải công nghiệp & thực phẩm theo quy định môi trường").strip()
        disp_no = f"PHH-{day().replace('-', '')}-{cnt + 1:02d}"
        is_mgr = rl == "admin"
        st = "approved" if is_mgr else "pending"
        b0, _ = disp_lines[0]
        tot_qty = sum(q for _, q in disp_lines)
        zones_txt = ", ".join(dict.fromkeys((lb["zone"] or "Chờ xếp") for lb, _ in disp_lines))
        did = con.execute(
            """INSERT INTO slob_decisions
               (disp_no,action_type,status,product_id,batch_id,sku,product_name,pack,unit,batch_no,loc,qty,unit_price,
                discount_pct,target_channel,cause_tags,method,reason,created_by,created_name,approved_by,approved_name,approved_at,created_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0,'',?,?,?,?,?,?,?,?,?)""",
            (disp_no, "dispose", st, b0["product_id"], b0["id"] if len(disp_lines) == 1 else None,
             b0["sku"] if len(disp_lines) == 1 else f"{b0['sku']} (+{len(disp_lines)-1} lô)",
             b0["pname"], b0["pack"], b0["unit"] or "thùng",
             ", ".join(lb["batch_no"] for lb, _ in disp_lines[:4]), zones_txt, tot_qty, b0["price"] or 0,
             causes, method, reason, un, nm, un if is_mgr else None, nm if is_mgr else None, ts if is_mgr else None, ts),
        ).lastrowid

        for lb, iq in disp_lines:
            if lb["reserved"] == 0 and lb["q_status"] != "quarantine":
                con.execute("UPDATE batches SET q_status='quarantine' WHERE id=?", (lb["id"],))
            l_loc = f"{lb['zone']}-{lb['bin']:02d}" if lb["zone"] and lb["bin"] else "Khu cách ly"
            con.execute(
                """INSERT INTO slob_decision_items
                   (dec_id,product_id,batch_id,sku,product_name,unit,batch_no,loc,qty_propose,qty_actual,unit_price)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                (did, lb["product_id"], lb["id"], lb["sku"], lb["pname"], lb["unit"] or "thùng",
                 lb["batch_no"], l_loc, iq, iq if is_mgr else 0, lb["price"] or 0),
            )
            if is_mgr:
                _write_off_batch(con, lb["id"], iq, f"Xuất hủy theo {disp_no}: {reason}")

        if not is_mgr:
            notify_team(con, "admin",
                        f"[Chờ duyệt Phiếu Hủy Hàng · {disp_no}] {nm} (Lưu kho) đề nghị hủy {len(disp_lines)} lô ({tot_qty} thùng) — {causes}. "
                        "Nhờ Quản lý kho kiểm tra & phê duyệt xuất hủy.", disp_no)
        audit(con, "storage", "Lập Phiếu đề nghị hủy hàng (Mẫu 03-HH)", disp_no,
              f"{len(disp_lines)} dòng lô ({tot_qty} thùng): {causes} — trạng thái: {st}")
        return {"id": did, "disp_no": disp_no, "status": st, "action_type": "dispose"}

    if act == "re_slot_front":
        if not b:
            raise ValueError("Cần chọn lô hàng để dời ra kệ mặt trước")
        to_zone = str(d.get("to_zone") or b["zone"] or "").strip().upper()
        to_bin = int(d.get("to_bin") or 0)
        if not to_zone or to_bin <= 0:
            raise ValueError("Cần chọn ô kệ mặt trước đích để điều chuyển lô")
        start_transfer(con, b["id"], to_zone, to_bin, f"Ưu tiên FEFO/SLOB: {reason}")
        disp_no = f"SLOB-{day().replace('-', '')}-{cnt + 1:02d}"
        new_loc = f"{to_zone}-{to_bin:02d}"
        did = con.execute(
            """INSERT INTO slob_decisions
               (disp_no,action_type,status,product_id,batch_id,sku,product_name,pack,unit,batch_no,loc,qty,unit_price,
                discount_pct,target_channel,cause_tags,method,reason,created_by,created_name,approved_by,approved_name,approved_at,created_at)
               VALUES (?,?, 'applied',?,?,?,?,?,?,?,?,?,?,0,'','Cận hạn FEFO',?,?,?,?,?,?,?,?)""",
            (disp_no, "re_slot_front", pid, b["id"], p["sku"], p["name"], p["pack"], p["unit"] or "thùng",
             b["batch_no"], f"{loc_str} → {new_loc}", b["qty"], p["price"] or 0,
             f"Dời ra vị trí mặt trước {new_loc}", reason, un, nm, un, nm, ts, ts),
        ).lastrowid
        return {"id": did, "disp_no": disp_no, "status": "applied", "action_type": "re_slot_front"}

    # promo_push: Chốt phương án ưu tiên xuất FEFO / đề xuất khuyến mãi xả hàng chậm bán
    raw_q = d.get("qty")
    if isinstance(raw_q, bool):
        raise ValueError("Số lượng đề xuất xả không hợp lệ")
    qty = int(raw_q or (b["qty"] if b else 0))
    if qty <= 0:
        raise ValueError("Số lượng đề xuất xả / ưu tiên xuất phải lớn hơn 0")
    disc = max(0, min(80, int(d.get("discount_pct") or 20)))
    chan = str(d.get("target_channel") or "Kênh tạp hóa (chuẩn ≥40% HSD)").strip()
    method = str(d.get("method") or f"Ưu tiên xuất FEFO & đề xuất chiết khấu {disc}% qua {chan}").strip()
    disp_no = f"SLOB-{day().replace('-', '')}-{cnt + 1:02d}"
    did = con.execute(
        """INSERT INTO slob_decisions
           (disp_no,action_type,status,product_id,batch_id,sku,product_name,pack,unit,batch_no,loc,qty,unit_price,
            discount_pct,target_channel,cause_tags,method,reason,created_by,created_name,approved_by,approved_name,approved_at,created_at)
           VALUES (?, 'promo_push', 'applied',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        (disp_no, pid, b["id"] if b else None, p["sku"], p["name"], p["pack"], p["unit"] or "thùng",
         b["batch_no"] if b else None, loc_str, qty, p["price"] or 0, disc, chan,
         "Hàng chậm bán / Cận hạn", method, reason, un, nm, un, nm, ts, ts),
    ).lastrowid
    lot_ref = f"lô {b['batch_no']} ({loc_str})" if b else f"mã {p['sku']}"
    msg = (f"[Quyết định xử lý SLOB · {disp_no}] Nhóm 2 chốt phương án xả {qty} thùng {p['sku']} ({lot_ref}) — "
           f"ưu tiên {chan}, đề xuất giảm giá {disc}%. Lý do: {reason}")
    notify_team(con, "picking", msg, disp_no)
    notify_team(con, "shipping", msg, disp_no)
    notify_team(con, "admin", msg, disp_no)
    audit(con, "storage", "Quyết định phương án xả hàng SLOB/FEFO", disp_no, f"{p['sku']} ({qty} thùng, -{disc}%): {reason}")
    return {"id": did, "disp_no": disp_no, "status": "applied", "action_type": "promo_push"}


def approve_slob_decision(con, did, reject=False, note=""):
    """Quản lý kho phê duyệt (hoặc từ chối) Phiếu Đề nghị Hủy hàng (Mẫu 03 - HH) -> thực hiện xuất hủy tồn kho."""
    sd = con.execute("SELECT * FROM slob_decisions WHERE id=?", (did,)).fetchone()
    if not sd or sd["status"] != "pending":
        raise ValueError("Phiếu đề nghị hủy hàng không tồn tại hoặc đã xử lý")
    un, nm, _ = actor()
    ts = now_iso()
    if reject:
        con.execute("UPDATE slob_decisions SET status='rejected', approved_by=?, approved_name=?, approved_at=? WHERE id=?",
                    (un, nm, ts, did))
        audit(con, "storage", "Từ chối Phiếu hủy hàng", sd["disp_no"], note or "Giữ nguyên lô cách ly để kiểm tra lại")
        return {"disp_no": sd["disp_no"], "status": "rejected"}
    if sd["action_type"] == "dispose":
        lines = rows(con, "SELECT * FROM slob_decision_items WHERE dec_id=?", (did,))
        if lines:
            for ln in lines:
                if ln["batch_id"]:
                    _write_off_batch(con, ln["batch_id"], ln["qty_propose"], f"Xuất hủy theo {sd['disp_no']}: {sd['reason']}")
                con.execute("UPDATE slob_decision_items SET qty_actual=? WHERE id=?", (ln["qty_propose"], ln["id"]))
        elif sd["batch_id"]:
            _write_off_batch(con, sd["batch_id"], sd["qty"], f"Xuất hủy theo {sd['disp_no']}: {sd['reason']}")
    con.execute("UPDATE slob_decisions SET status='approved', approved_by=?, approved_name=?, approved_at=? WHERE id=?",
                (un, nm, ts, did))
    audit(con, "storage", "Phê duyệt Phiếu hủy hàng (Mẫu 03-HH)", sd["disp_no"],
          f"Đã xuất hủy {sd['qty']} thùng ({sd['sku']})")
    notify_team(con, "storage",
                f"[Đã duyệt xuất hủy · {sd['disp_no']}] Quản lý kho ({nm}) đã phê duyệt Phiếu Hủy Hàng ({sd['qty']} thùng), sẵn sàng in biên bản Mẫu 03-HH.",
                sd["disp_no"])
    return {"disp_no": sd["disp_no"], "status": "approved"}


def list_slob_decisions(con):
    """Danh sách quyết định xử lý SLOB và Phiếu Hủy Hàng (Mẫu số 03 - HH, hỗ trợ nhiều dòng mặt hàng)."""
    items = rows(con, "SELECT * FROM slob_decisions ORDER BY id DESC LIMIT 50")
    if not items:
        return []
    ids = [r["id"] for r in items]
    by_dec = {i: [] for i in ids}
    for ln in rows(con, f"SELECT * FROM slob_decision_items WHERE dec_id IN ({','.join('?' * len(ids))}) ORDER BY id", ids):
        ln["line_total"] = ln["qty_propose"] * ln["unit_price"]
        by_dec[ln["dec_id"]].append(ln)
    for r in items:
        lns = by_dec.get(r["id"], [])
        if not lns and r["action_type"] == "dispose":
            lns = [{
                "sku": r["sku"], "product_name": r["product_name"], "unit": r["unit"] or "thùng",
                "batch_no": r["batch_no"], "loc": r["loc"], "qty_propose": r["qty"],
                "qty_actual": 0 if r["status"] == "rejected" else r["qty"],
                "unit_price": r["unit_price"] or 0, "line_total": (r["qty"] or 0) * (r["unit_price"] or 0),
            }]
        r["items"] = lns
        r["total_amount"] = sum(x["line_total"] for x in lns) if lns else (r["qty"] or 0) * (r["unit_price"] or 0)
        r["net_recovery"] = int(r["total_amount"] * max(0, 100 - (r["discount_pct"] or 0)) / 100) if r["action_type"] != "dispose" else 0
    return items


# ---------- Phiếu Trả Hàng 2 chiều (Mẫu số: 04 - TH: Khách hàng trả về kho / Kho xuất trả Nhà cung cấp) ----------
def create_return_voucher(con, d):
    """Lập Phiếu Trả Hàng chuẩn Mẫu số 04 - TH:
    - customer_in: Nhập lại hàng Khách hàng trả (Nợ 1561 / Có 632) -> tạo lô ở trạng thái Hold + treo chờ Nhóm 2 kiểm QC & xếp kệ.
    - supplier_out: Xuất trả lại Nhà cung cấp (Nợ 331 / Có 1561) -> xuất trừ tồn lô lỗi trong kho (nếu chọn batch_id) hoặc lập từ biên bản Dock."""
    rtype = str(d.get("return_type") or "").strip()
    if rtype not in ("customer_in", "supplier_out"):
        raise ValueError("Loại giao dịch trả hàng không hợp lệ (customer_in / supplier_out)")
    partner = str(d.get("partner_name") or "").strip()
    reason = str(d.get("reason") or "").strip()
    if not partner or not reason:
        raise ValueError("Cần nhập Tên đối tác (Khách hàng / NCC) và Lý do trả hàng")
    raw_items = d.get("items")
    if not isinstance(raw_items, list) or not raw_items:
        raise ValueError("Cần ít nhất 1 dòng mặt hàng trong Phiếu Trả Hàng (Mẫu 04 - TH)")

    prepared = []
    for idx, it in enumerate(raw_items, 1):
        if not isinstance(it, dict):
            raise ValueError(f"Dòng hàng trả thứ {idx} không hợp lệ")
        rpid, rbid, rdoc, ract = it.get("product_id"), it.get("batch_id"), it.get("doc_qty"), it.get("actual_qty") or it.get("qty")
        if any(isinstance(x, bool) for x in (rpid, rbid, rdoc, ract)):
            raise ValueError("Mã sản phẩm và số lượng trả phải là số nguyên")
        try:
            pid = int(rpid or 0)
            bid = int(rbid) if rbid not in (None, "", 0, "0") else None
            act_q = int(ract or 0)
            doc_q = int(rdoc) if rdoc not in (None, "") else act_q
        except (TypeError, ValueError):
            raise ValueError("Mã sản phẩm và số lượng trả phải là số nguyên") from None
        if act_q <= 0 or doc_q <= 0:
            raise ValueError(f"Số lượng ở dòng thứ {idx} phải lớn hơn 0")

        b_row = None
        if bid:
            b_row = con.execute("""SELECT b.*, p.sku, p.name AS pname, p.unit, p.price, p.storage, p.shelf
                                   FROM batches b JOIN products p ON p.id=b.product_id WHERE b.id=?""", (bid,)).fetchone()
            if not b_row:
                raise ValueError(f"Lô hàng #{bid} không tồn tại")
            pid = b_row["product_id"]
        p = con.execute("SELECT * FROM products WHERE id=?", (pid,)).fetchone()
        if not p:
            raise ValueError(f"Sản phẩm dòng {idx} không tồn tại")

        if rtype == "customer_in":
            exp_str = as_day(str(it.get("exp") or day(p["shelf"] or 120)), "Hạn sử dụng hàng khách trả")
            if exp_str <= day():
                raise ValueError(f"Mặt hàng {p['sku']} đã hết hạn ({exp_str}), không đủ điều kiện nhận hoàn về kho")
            check_receiving_cap(con, p["storage"], act_q)
            lot_no = str(it.get("batch_no") or "").strip() or f"HT-{p['sku'].replace('SKU-', '')}-{day().replace('-', '')[4:]}"
        else:
            if b_row:
                if b_row["locked"] or (b_row["qty"] - b_row["reserved"]) < act_q:
                    raise ValueError(f"Lô {b_row['batch_no']} đang khóa hoặc không đủ tồn khả dụng để xuất trả NCC")
            exp_str = b_row["exp"] if b_row else str(it.get("exp") or "")
            lot_no = b_row["batch_no"] if b_row else str(it.get("batch_no") or "")

        prepared.append({
            "product_id": pid, "batch_id": bid, "sku": p["sku"], "product_name": p["name"],
            "unit": p["unit"] or "thùng", "price": p["price"] or 0, "storage": p["storage"],
            "doc_qty": doc_q, "actual_qty": act_q, "exp": exp_str, "batch_no": lot_no,
        })

    un, nm, _ = actor()
    ts = now_iso()
    cnt = con.execute("SELECT COUNT(*) FROM return_vouchers").fetchone()[0]
    pth_no = f"PTH-{day().replace('-', '')}-{cnt + 1:02d}"
    def_wh = "Kho Tổng StockOps (Khu vực tiếp nhận & kiểm định hàng hoàn)" if rtype == "customer_in" else "Kho Tổng StockOps (Cửa xuất trả Nhà cung cấp)"
    def_att = ("01 Biên bản nhận lại hàng bán bị trả lại & Phiếu kiểm tra QC tái nhập kho"
               if rtype == "customer_in" else "01 Biên bản đối chiếu hàng lỗi / trả lại Nhà cung cấp (RTV)")

    rid = con.execute(
        """INSERT INTO return_vouchers
           (pth_no,return_type,partner_name,contact_person,contact_phone,orig_doc_no,warehouse_loc,reason,attached_docs,created_by,created_name,created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
        (pth_no, rtype, partner, str(d.get("contact_person") or "").strip(), str(d.get("contact_phone") or "").strip(),
         str(d.get("orig_doc_no") or "").strip(), str(d.get("warehouse_loc") or "").strip() or def_wh,
         reason, str(d.get("attached_docs") or "").strip() or def_att, un, nm, ts),
    ).lastrowid

    for it in prepared:
        new_bid = it["batch_id"]
        if rtype == "customer_in":
            new_bid = con.execute(
                "INSERT INTO batches (product_id,batch_no,exp,qty,zone,bin,q_status,received_at) VALUES (?,?,?,?,NULL,NULL,'hold',?)",
                (it["product_id"], it["batch_no"], it["exp"], it["actual_qty"], ts),
            ).lastrowid
            log(con, "IN", it["product_id"], it["batch_no"], it["actual_qty"],
                f"Nhập lại hàng khách trả ({pth_no}) — chờ Nhóm 2 kiểm QC & xếp kệ", bid=new_bid)
        elif it["batch_id"]:
            _write_off_batch(con, it["batch_id"], it["actual_qty"], f"Xuất trả NCC theo {pth_no}: {reason}")

        con.execute(
            """INSERT INTO return_voucher_items
               (return_id,product_id,batch_id,sku,product_name,unit,doc_qty,actual_qty,unit_price,exp,batch_no)
               VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
            (rid, it["product_id"], new_bid, it["sku"], it["product_name"], it["unit"],
             it["doc_qty"], it["actual_qty"], it["price"], it["exp"], it["batch_no"]),
        )

    tot_q = sum(x["actual_qty"] for x in prepared)
    mod = "shipping" if rtype == "customer_in" else "inbound"
    audit(con, mod, "Lập Phiếu Trả Hàng (Mẫu 04-TH)", pth_no,
          f"{'Khách hàng trả' if rtype == 'customer_in' else 'Xuất trả NCC'} ({partner}): {len(prepared)} mã, {tot_q} thùng")
    if rtype == "customer_in":
        notify_team(con, "storage",
                    f"[Hàng hoàn khách trả · {pth_no}] Tiếp nhận {len(prepared)} mã ({tot_q} thùng) từ {partner} đang ở trạng thái "
                    "Tạm giữ QC (Hold) & chờ xếp kệ. Nhờ Nhóm 2 kiểm định QC và bố trí ô kệ.", pth_no)
    return {"id": rid, "pth_no": pth_no, "return_type": rtype}


def list_return_vouchers(con, rtype=None):
    """Danh sách Phiếu Trả Hàng (Mẫu số: 04 - TH) kèm chi tiết các dòng hàng."""
    sql = "SELECT * FROM return_vouchers" + (" WHERE return_type=?" if rtype else "") + " ORDER BY id DESC LIMIT 50"
    vchs = rows(con, sql, (rtype,) if rtype else ())
    if not vchs:
        return []
    ids = [v["id"] for v in vchs]
    by_id = {i: [] for i in ids}
    for it in rows(con, f"SELECT * FROM return_voucher_items WHERE return_id IN ({','.join('?' * len(ids))}) ORDER BY id", ids):
        it["line_total"] = it["actual_qty"] * it["unit_price"]
        by_id[it["return_id"]].append(it)
    for v in vchs:
        lns = by_id.get(v["id"], [])
        v["items"] = lns
        v["total_doc_qty"] = sum(x["doc_qty"] for x in lns)
        v["total_actual_qty"] = sum(x["actual_qty"] for x in lns)
        v["total_amount"] = sum(x["line_total"] for x in lns)
    return vchs


# ---------- Nhóm 3: Pick List, Quét tại kệ, Báo sự cố & Bàn đóng gói ----------
def create_pick_list(con, so_ids, method, assignee, zone_filter=""):
    """CV1: Gom đơn tạo lệnh lấy hàng (single/batch/zone), chọn lô FEFO và gán Picker."""
    if method not in ("single", "batch", "zone"):
        raise ValueError("Phương thức lấy hàng phải là single, batch hoặc zone")
    if not assignee:
        raise ValueError("Cần chọn nhân viên phụ trách (Picker)")
    ids = [int(x) for x in (so_ids or [])]
    if not ids:
        raise ValueError("Cần chọn ít nhất 1 đơn hàng để tạo Pick List")

    n = con.execute("SELECT COUNT(*) FROM pick_lists").fetchone()[0]
    pick_no = f"PL-{n + 1:04d}"
    ts = now_iso()
    un = actor()[0]
    cur = con.execute(
        "INSERT INTO pick_lists (pick_no,method,assignee,zone_filter,status,created_by,created_at) VALUES (?,?,?,?,?,?,?)",
        (pick_no, method, assignee, zone_filter or None, "picking", un, ts),
    )
    pl_id = cur.lastrowid

    for sid in ids:
        so = con.execute("SELECT status, so_no FROM sos WHERE id=?", (sid,)).fetchone()
        if not so or so["status"] != "new":
            raise ValueError(f"Đơn #{sid} không ở trạng thái Chờ soạn hàng")
        do_pick(con, sid)
        con.execute("UPDATE picks SET picked_qty=0 WHERE so_id=? AND released=0", (sid,))
        con.execute("UPDATE sos SET pack_status='picking', pick_list_id=?, tote_code=?, pick_started_at=? WHERE id=?",
                    (pl_id, f"TOTE-{sid:02d}", ts, sid))
    audit(con, "picking", "Tạo Pick List", pick_no, f"Phương thức {method}, giao {assignee} ({len(ids)} đơn)")
    return {"pick_list_id": pl_id, "pick_no": pick_no}


def _match_bin(input_code, zone, bin_no):
    """Khớp mã vạch kệ dạng 'DRY-04' hoặc 'Z01-...-B04' hoặc số ô."""
    s = (input_code or "").strip().upper()
    if not s:
        return False
    std = f"{zone}-{bin_no:02d}".upper()
    if s == std or s == f"{zone}{bin_no:02d}".upper():
        return True
    return s.endswith(f"-B{bin_no:02d}") or s == str(bin_no)


def scan_pick_stop(con, pl_id, pick_id, bin_code, sku_code, qty):
    """CV2: Quét xác nhận Bin Barcode + SKU Barcode tại kệ và cập nhật số lượng thực lấy."""
    row = con.execute(
        """SELECT k.*, s.pick_list_id, s.so_no, p.sku, COALESCE(p.barcode, '') AS barcode,
                  b.zone, b.bin, b.batch_no
           FROM picks k JOIN sos s ON s.id=k.so_id
           JOIN products p ON p.id=s.product_id JOIN batches b ON b.id=k.batch_id
           WHERE k.id=? AND k.released=0""",
        (pick_id,),
    ).fetchone()
    if not row or row["pick_list_id"] != pl_id:
        raise ValueError("Không tìm thấy chặng lấy hàng trong Pick List")
    if not _match_bin(bin_code, row["zone"], row["bin"]):
        raise ValueError(f"Quét nhầm kệ! Yêu cầu vị trí {row['zone']}-{row['bin']:02d}")
    sc = (sku_code or "").strip().upper()
    if not sc or (sc != row["sku"].upper() and sc != row["barcode"].upper() and row["sku"].upper() not in sc):
        raise ValueError(f"Quét nhầm sản phẩm! Yêu cầu mã {row['sku']}")
    rem = row["qty"] - row["picked_qty"]
    if qty <= 0 or qty > rem:
        raise ValueError(f"Số lượng xác nhận phải từ 1 đến {rem}")

    con.execute("UPDATE picks SET picked_qty=picked_qty+? WHERE id=?", (qty, pick_id))
    # Kiểm tra đơn này đã lấy xong toàn bộ chặng chưa -> chuyển sang Chờ đóng gói
    left_so = con.execute("SELECT COUNT(*) FROM picks WHERE so_id=? AND released=0 AND picked_qty<qty", (row["so_id"],)).fetchone()[0]
    if left_so == 0:
        con.execute("UPDATE sos SET pack_status='waiting_pack' WHERE id=?", (row["so_id"],))
    # Kiểm tra cả Pick List đã lấy xong chưa
    left_pl = con.execute(
        """SELECT COUNT(*) FROM picks k JOIN sos s ON s.id=k.so_id
           WHERE s.pick_list_id=? AND k.released=0 AND k.picked_qty<k.qty""",
        (pl_id,),
    ).fetchone()[0]
    if left_pl == 0:
        con.execute("UPDATE pick_lists SET status='completed', completed_at=? WHERE id=?", (now_iso(), pl_id))
    audit(con, "picking", "Quét lấy hàng tại kệ", row["so_no"], f"Kệ {row['zone']}-{row['bin']:02d}: +{qty} {row['sku']} ({row['batch_no']})")
    return {"so_done": left_so == 0, "pl_done": left_pl == 0}


def report_picking_issue(con, pl_id, pick_id, reason, actual_qty):
    """CV2: Báo cáo sự cố tại kệ (hết hàng/hỏng/sai vị trí), tự mở phiếu kiểm kê cho Storage và điều hướng kệ dự phòng."""
    row = con.execute(
        """SELECT k.*, s.pick_list_id, s.so_no, s.product_id, b.zone, b.bin, b.batch_no, b.locked, p.sku
           FROM picks k JOIN sos s ON s.id=k.so_id
           JOIN batches b ON b.id=k.batch_id JOIN products p ON p.id=s.product_id
           WHERE k.id=? AND k.released=0""",
        (pick_id,),
    ).fetchone()
    if not row:
        raise ValueError("Không tìm thấy dòng lấy hàng")
    if actual_qty < 0 or actual_qty >= row["qty"]:
        raise ValueError("Số lượng thực tế phải nhỏ hơn số lượng yêu cầu")

    missing = row["qty"] - actual_qty
    # Tìm lô dự phòng ở kệ khác còn đủ phần thiếu (chỉ lấy lô đã xếp kệ)
    alt = con.execute(
        """SELECT id, batch_no, zone, bin, qty - reserved AS av FROM batches
           WHERE product_id=? AND id!=? AND exp>=? AND qty-reserved>=? AND q_status='ok' AND locked=0
             AND zone IS NOT NULL AND bin IS NOT NULL
           ORDER BY exp, id LIMIT 1""",
        (row["product_id"], row["batch_id"], day(), missing),
    ).fetchone()

    un = actor()[0]
    con.execute(
        """INSERT INTO picking_issues (pick_list_id,so_id,batch_id,zone,bin,reason,expected_qty,actual_qty,reassigned_batch_id,status,created_by,created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
        (pl_id, row["so_id"], row["batch_id"], row["zone"], row["bin"], reason or "Hết hàng tại kệ",
         row["qty"], actual_qty, alt["id"] if alt else None, "resolved" if alt else "open", un, now_iso()),
    )

    if alt:
        # Điều chỉnh pick cũ về actual_qty (nếu =0 thì release) và tạo pick mới sang lô dự phòng
        con.execute("UPDATE batches SET reserved=reserved-? WHERE id=?", (missing, row["batch_id"]))
        if actual_qty > 0:
            con.execute("UPDATE picks SET qty=?, picked_qty=?, issue_reason=? WHERE id=?", (actual_qty, actual_qty, reason, pick_id))
        else:
            con.execute("UPDATE picks SET released=1, issue_reason=? WHERE id=?", (reason, pick_id))
        con.execute("UPDATE batches SET reserved=reserved+? WHERE id=?", (missing, alt["id"]))
        con.execute("INSERT INTO picks (so_id,batch_id,qty,picked_qty) VALUES (?,?,?,0)", (row["so_id"], alt["id"], missing))
        alt_spot = f"{alt['zone']}-{alt['bin']:02d}"
        msg = f"Đã điều hướng {missing} {row['sku']} sang kệ dự phòng {alt_spot} (lô {alt['batch_no']})"
    else:
        con.execute("UPDATE picks SET issue_reason=? WHERE id=?", (reason, pick_id))
        con.execute("UPDATE sos SET pack_status='issue' WHERE id=?", (row["so_id"],))
        if pl_id:
            con.execute("UPDATE pick_lists SET status='issue' WHERE id=?", (pl_id,))
        alt_spot = None
        msg = f"Không còn kệ dự phòng cho {missing} {row['sku']} — đơn chuyển sang trạng thái Báo lỗi"

    # Tự mở lệnh kiểm kê đột xuất cho lô có sự cố để Nhóm 2 (Lưu kho) kiểm đếm lại ngay
    count_id = None
    if not row["locked"] and row["zone"] and row["bin"]:
        try:
            open_count(con, row["batch_id"], f"[Sự cố Soạn hàng · {row['so_no']}] {reason or 'Hết hàng/sai vị trí tại kệ'}")
            cc = con.execute("SELECT id FROM cycle_counts WHERE batch_id=? ORDER BY id DESC LIMIT 1", (row["batch_id"],)).fetchone()
            count_id = cc["id"] if cc else None
        except ValueError:
            count_id = None

    notify_team(con, "storage", f"Sự cố tại kệ {row['zone']}-{row['bin']:02d} ({row['sku']}): {reason}. Cần kiểm kê lại.", row["so_no"])
    audit(con, "picking", "Báo sự cố tại kệ", row["so_no"], msg)
    return {"reassigned_spot": alt_spot, "count_id": count_id, "message": msg}


def verify_pack_item(con, so_id, sku_code="", qty=1, qc_fail=False, note=""):
    """CV3: Scan-to-Verify từng món tại Bàn đóng gói hoặc Báo lỗi QC để Picker đổi hàng."""
    so = con.execute(
        """SELECT s.*, p.sku, COALESCE(p.barcode, '') AS barcode
           FROM sos s JOIN products p ON p.id=s.product_id WHERE s.id=?""",
        (so_id,),
    ).fetchone()
    if not so or so["status"] != "picked":
        raise ValueError("Đơn không ở trạng thái có thể đóng gói")

    if qc_fail:
        con.execute("UPDATE sos SET pack_status='issue', audit_note=? WHERE id=?", (note or "Packer báo lỗi QC ngoại quan", so_id))
        con.execute(
            """INSERT INTO picking_issues (pick_list_id,so_id,reason,expected_qty,actual_qty,status,created_by,created_at)
               VALUES (?,?,?,?,0,'open',?,?)""",
            (so["pick_list_id"], so_id, note or "Lỗi ngoại quan tại bàn đóng gói (QC)", so["qty"], actor()[0], now_iso()),
        )
        audit(con, "picking", "Báo lỗi QC tại đóng gói", so["so_no"], note or "Yêu cầu Picker đổi hàng")
        return {"qc_fail": True}

    sc = (sku_code or "").strip().upper()
    if not sc or (sc != so["sku"].upper() and sc != so["barcode"].upper() and so["sku"].upper() not in sc):
        raise ValueError(f"CẢNH BÁO ĐỎ: Quét nhầm sản phẩm! Đơn {so['so_no']} yêu cầu {so['sku']}")

    pks = rows(con, "SELECT id, qty, verified_qty FROM picks WHERE so_id=? AND released=0 ORDER BY id", (so_id,))
    rem_tot = sum(k["qty"] - k["verified_qty"] for k in pks)
    if qty <= 0 or qty > rem_tot:
        raise ValueError(f"CẢNH BÁO ĐỎ: Quét vượt quá số lượng đơn hàng (còn thiếu {rem_tot})")

    left = qty
    for k in pks:
        if left == 0:
            break
        take = min(left, k["qty"] - k["verified_qty"])
        if take > 0:
            con.execute("UPDATE picks SET verified_qty=verified_qty+? WHERE id=?", (take, k["id"]))
            left -= take
    con.execute("UPDATE sos SET pack_status='packing' WHERE id=?", (so_id,))
    verified_now = sum(k["verified_qty"] for k in pks) + qty
    return {"verified": verified_now, "total": so["qty"], "done": verified_now == so["qty"]}


def complete_packing(con, so_id, material_code, weight_kg, tracking_code):
    """CV4: Trừ vật tư đóng gói, lưu cân nặng & quét vận đơn chốt Hoàn tất đóng gói."""
    so = con.execute("SELECT * FROM sos WHERE id=?", (so_id,)).fetchone()
    if not so or so["status"] != "picked":
        raise ValueError("Đơn chưa ở trạng thái đóng gói")
    pks = rows(con, "SELECT qty, verified_qty FROM picks WHERE so_id=? AND released=0", (so_id,))
    if not pks or any(k["verified_qty"] < k["qty"] for k in pks):
        raise ValueError("Chưa quét đối chiếu đủ 100% sản phẩm trong đơn")
    if not tracking_code:
        raise ValueError("Cần quét lại mã vạch vận đơn vừa in để xác nhận")
    if weight_kg <= 0:
        raise ValueError("Trọng lượng sau đóng gói phải > 0 kg")

    mat = con.execute("SELECT * FROM pack_materials WHERE code=?", (material_code,)).fetchone()
    if not mat:
        raise ValueError("Vật tư đóng gói không hợp lệ")
    if mat["stock"] <= 0:
        raise ValueError(f"Vật tư {mat['name']} đã hết tồn kho")
    con.execute("UPDATE pack_materials SET stock=stock-1 WHERE id=?", (mat["id"],))
    con.execute(
        """UPDATE sos SET pack_status='packed', pack_material=?, pack_weight_kg=?, tracking_code=?, packed_at=?
           WHERE id=?""",
        (material_code, weight_kg, tracking_code, now_iso(), so_id),
    )
    audit(con, "picking", "Hoàn tất đóng gói", so["so_no"], f"Vật tư {material_code}, {weight_kg}kg, Vận đơn {tracking_code}")
    return {"tracking_code": tracking_code}


def ledger_gaps(con):
    """Đối soát sổ giao dịch với tồn: các lô có SUM(txs.qty) khác batches.qty. Rỗng = sổ khớp.
    Dùng cho test và lệnh `python database.py check`."""
    return rows(con, """SELECT b.id, b.batch_no, b.qty, COALESCE(SUM(t.qty), 0) AS ledger
                        FROM batches b LEFT JOIN txs t ON t.batch_id = b.id
                        GROUP BY b.id HAVING b.qty != COALESCE(SUM(t.qty), 0) ORDER BY b.id""")


# ---------- Khung chạy nghiệp vụ trong transaction ----------
def run(fn, *args):
    """Chạy 1 nghiệp vụ trong 1 transaction.

    Lỗi nghiệp vụ (ValueError) -> tự hoàn tác và trả lời cho giao diện.
    Dùng chung cho các route: soạn hàng, xuất kho, điều chỉnh...
    """
    con = db()
    try:
        with con:              # with con = 1 transaction, lỗi thì rollback toàn bộ
            lock(con)
            r = fn(con, *args)
    except ValueError as e:
        return bad(str(e))
    except sqlite3.IntegrityError:   # DB tự chặn (vd tồn âm) -> báo dễ hiểu thay vì lỗi 500
        return bad("Dữ liệu vừa thay đổi, hãy tải lại trang rồi thử lại", 409)
    finally:
        con.close()
    from flask import jsonify
    return jsonify(ok=True, **(r if isinstance(r, dict) else {}))   # hàm trả dict -> gửi kèm (vd số biên bản)
