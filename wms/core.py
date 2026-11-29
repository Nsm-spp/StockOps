"""Nghiệp vụ lõi dùng chung: FEFO, xuất kho, cảnh báo, tính KPI.

Đây là "bộ não" của kho. Các feature chỉ gọi lại các hàm ở đây,
nhờ vậy quy tắc (vd không cho tồn âm) nằm 1 chỗ duy nhất.
"""
import sqlite3
import time
from datetime import date

from flask import g, has_request_context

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
    po = con.execute("""SELECT o.*, p.sku, p.name AS pname, p.unit, p.supplier, p.storage, p.shelf, p.qc
                        FROM pos o JOIN products p ON p.id=o.product_id WHERE o.id=?""", (po_id,)).fetchone()
    if not po or po["status"] != "pending":
        raise ValueError("PO không tồn tại hoặc đã nhận/đã từ chối")
    return po


def do_receive(con, po_id, no, exp, ok, dmg, zone=None, temp=None, why="", b=None):
    """Nhận hàng cho 1 PO: tạo lô mới ở khu đúng nhiệt độ, kiểm sức chứa, cộng tồn và ghi sổ IN.
    ok: số thùng đạt (nhập kho), dmg: số thùng hỏng (ghi lên PO, không nhập kho, tự lập biên bản trả 1 phần).
    zone + b: ô người nhận chọn (gợi ý Slotting); chỉ có zone hoặc bỏ trống thì tự chọn ô trống đầu tiên.
    temp: nhiệt độ đo ở thùng xe (None = không đo). PO cần QC hoặc SKU có qc=1 trong danh mục thì lô BẮT BUỘC
    vào trạng thái cách ly (quy định Nhập hàng số 4), Lưu kho đổi về 'ok' sau khi QC đạt.
    Trả {"rej_no": ...} khi có biên bản trả hàng hỏng."""
    if ok <= 0 or dmg < 0 or not no:
        raise ValueError("Cần số lô và số lượng đạt > 0 (từ chối cả chuyến thì dùng nút Từ chối tại Dock)")
    exp = as_day(exp, "Hạn dùng")
    if exp <= day():
        raise ValueError("Hạn dùng phải sau hôm nay (không nhận hàng hết hạn, hãy lập biên bản Từ chối tại Dock)")
    po = open_po(con, po_id)
    check_temp(po["storage"], temp)
    z, b = place_at(con, po["storage"], ok, zone, b) if zone and b else pick_zone(con, po["storage"], ok, zone)
    q = "quarantine" if po["need_qc"] or po["qc"] else "ok"
    bid = con.execute("INSERT INTO batches (product_id,batch_no,exp,qty,zone,bin,q_status,received_at) VALUES (?,?,?,?,?,?,?,?)",
                      (po["product_id"], no, exp, ok, z["code"], b, q, now_iso())).lastrowid
    con.execute("UPDATE pos SET status='received', plan_status='received', recv=?, dmg=? WHERE id=?", (ok, dmg, po_id))
    log(con, "IN", po["product_id"], no, ok, f"Nhận {po['po_no']} vào {z['code']}-{b:02d}", bid=bid)
    rej = None
    if dmg > 0:   # hàng móp/hỏng lúc dỡ xe: trả NCC ngay tại Dock
        rej = add_rejection(con, po, "partial", dmg, ok, why or "Hàng móp méo / rách vỡ bao bì lúc dỡ xe", temp)
    audit(con, "inbound", "Nhận hàng vào kho", po["po_no"],
          f"Nhập lô {no} ({ok} thùng đạt, {dmg} thùng trả tại Dock{' · ' + rej if rej else ''}) vào {z['code']}-{b:02d}, HSD {exp}")
    left = (date.fromisoformat(exp) - today()).days
    if left <= NEAR:   # lô cận date: báo Lưu kho và Soạn hàng ưu tiên
        msg = (f"[Cảnh báo cận date] {po['po_no']} vừa nhập lô {no} ({po['sku']} - {ok} thùng) tại {z['code']}-{b:02d} "
               f"chỉ còn {left} ngày hạn. Lưu kho ưu tiên kệ tầng 1, Soạn hàng đẩy lên đầu danh sách FEFO.")
        notify_team(con, "storage", msg, no)
        notify_team(con, "picking", msg, no)
    return {"rej_no": rej}


def do_reject_po(con, po_id, why, temp=None, plate="", driver=""):
    """Từ chối cả chuyến hàng tại Dock: PO thành 'rejected', không nhập kho, lập biên bản RTV cho tài xế chở về."""
    if not why:
        raise ValueError("Cần chọn hoặc nhập lý do từ chối hàng tại Dock")
    po = open_po(con, po_id)
    plate, driver = plate or po["plate"] or "", driver or po["driver"] or ""
    con.execute("""UPDATE pos SET status='rejected', plan_status='rejected', recv=0, dmg=?, reject_reason=?,
                   plate=?, driver=? WHERE id=?""", (po["qty"], why, plate or None, driver or None, po_id))
    rej = add_rejection(con, po, "full", po["qty"], 0, why, temp, plate, driver)
    t = f", nhiệt đo {temp:g}°C" if temp is not None else ""
    audit(con, "inbound", "Từ chối toàn bộ tại Dock", po["po_no"],
          f"Biên bản {rej}: trả toàn bộ {po['qty']} thùng {po['sku']} cho {po['supplier']}{t}. Lý do: {why}")
    notify_team(con, "admin", f"[Từ chối tại Dock · {rej}] {po['po_no']} ({po['sku']} x{po['qty']}) bị từ chối nhận: {why}", rej)
    notify_team(con, "storage", f"[Giải phóng kệ · {rej}] {po['po_no']} đã bị từ chối tại Dock, không nhập vào kho.", rej)
    return {"rej_no": rej}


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
    con.execute("UPDATE sos SET status='picked', pack_status='waiting_pack', pick_started_at=COALESCE(pick_started_at, ?), staged_at=?, audit_status='pending' WHERE id=?",
                (now_iso(), now_iso(), so_id))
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
    con.execute("""UPDATE sos SET status='new', pack_status='waiting_pick', pick_list_id=NULL, tote_code=NULL,
                   pack_material=NULL, pack_weight_kg=NULL, tracking_code=NULL, pick_started_at=NULL, packed_at=NULL,
                   audit_status='pending', trip_id=NULL, staged_at=NULL WHERE id=?""", (so_id,))


def do_cancel(con, so_id):
    """Hủy đơn chưa xuất kho: đơn đã soạn thì trả hàng giữ về lô trước. Đơn đã xuất kho không hủy được."""
    so = con.execute("SELECT status FROM sos WHERE id=?", (so_id,)).fetchone()
    if not so or so["status"] not in ("new", "picked"):
        raise ValueError("Chỉ hủy được đơn chưa xuất kho")
    release(con, so_id)
    con.execute("UPDATE sos SET status='cancelled', trip_id=NULL WHERE id=?", (so_id,))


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
    """Tồn khả dụng theo sản phẩm (chỉ tính lô còn hạn và đạt chất lượng)."""
    return rows(con, """SELECT p.id, p.sku, p.name, p.safety, p.price, p.storage, COALESCE(p.shelf, 180) AS shelf_days,
                               p.weight_kg, COALESCE(p.vol, 0.04) AS vol_m3, p.fragile, p.lead_days,
                               COALESCE(SUM(CASE WHEN b.exp>=? AND b.q_status='ok' THEN b.qty-b.reserved END),0) AS av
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


# ---------- Đặt hàng & điều chỉnh tồn ----------
# Hai hàm ghi này KHÔNG tự gọi lock(con): nơi gọi (core.run() hoặc nút xác nhận đề xuất của Kvis)
# giữ khóa, vì BEGIN IMMEDIATE không gọi lồng nhau được.
def create_po(con, pid, qty, eta, asn=None):
    """Tạo PO chờ nhận, tự đánh số PO-xxx và gắn cờ ưu tiên (po_flag); trả về số PO.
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
    audit(con, "inbound", "Tạo đơn mua (PO)", no, f"Đặt {qty} thùng {p['sku']} ({'Cờ Đỏ' if prio == 'urgent' else 'Cờ Xanh'})")
    return no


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
    no = f"SO-{con.execute('SELECT COUNT(*) FROM sos').fetchone()[0] + 1:03d}"
    con.execute("INSERT INTO sos (so_no,customer,product_id,qty,due,channel,min_shelf_pct,route_zone) VALUES (?,?,?,?,?,?,?,?)",
                (no, customer, pid, qty, due, ch, pct, route))
    audit(con, "picking", "Tạo đơn bán (SO)", no,
          f"{customer} ({CHANNEL_INFO[ch]['name']}, ≥{pct}% HSD, tuyến {route}): {qty} thùng {p['sku']}")
    return no


def do_adjust(con, bid, delta, note):
    """Điều chỉnh tồn 1 lô (kiểm kê lệch, hàng vỡ, hủy lô); delta âm = giảm.
    Luật: không âm, không thấp hơn phần đã giữ cho đơn, không vượt sức chứa khu."""
    b = con.execute("""SELECT b.*, p.sku, z.cap, z.name AS zname FROM batches b JOIN zones z ON z.code=b.zone
                       JOIN products p ON p.id=b.product_id WHERE b.id=?""", (bid,)).fetchone()
    if not b or delta == 0:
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
    audit(con, "storage", "Cập nhật trạng thái QC", b["batch_no"], f"{b['sku']} ({b['zone']}-{b['bin']:02d}) → {st}: {note}")
    if st != "ok":
        notify_team(con, "picking", f"Lô {b['batch_no']} ({b['sku']}) vừa chuyển sang '{st}', tạm loại khỏi danh sách lấy FEFO.", b["batch_no"])


def start_transfer(con, bid, to_zone, to_bin, note=""):
    """Điều chuyển bước 1 (xuất nguồn): kiểm khu đích đúng loại kho, ô có thật và trống, đủ sức chứa;
    khóa lô (không soạn, không điều chỉnh) cho tới khi xác nhận nhập đích."""
    b = con.execute("SELECT b.*, p.sku, p.storage FROM batches b JOIN products p ON p.id=b.product_id WHERE b.id=?", (bid,)).fetchone()
    if not b or b["qty"] <= 0:
        raise ValueError("Lô hàng không tồn tại hoặc đã hết")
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
    """CV2: Báo cáo sự cố tại kệ (hết hàng/hỏng/sai vị trí), báo Storage kiểm kê và điều hướng kệ dự phòng."""
    row = con.execute(
        """SELECT k.*, s.pick_list_id, s.so_no, s.product_id, b.zone, b.bin, b.batch_no, p.sku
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
    # Tìm lô dự phòng ở kệ khác còn đủ phần thiếu
    alt = con.execute(
        """SELECT id, batch_no, zone, bin, qty - reserved AS av FROM batches
           WHERE product_id=? AND id!=? AND exp>=? AND qty-reserved>=? AND q_status='ok' AND locked=0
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

    notify_team(con, "storage", f"Sự cố tại kệ {row['zone']}-{row['bin']:02d} ({row['sku']}): {reason}. Cần kiểm kê lại.", row["so_no"])
    audit(con, "picking", "Báo sự cố tại kệ", row["so_no"], msg)
    return {"reassigned_spot": alt_spot, "message": msg}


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
