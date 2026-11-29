"""Chuyển bộ dữ liệu năm 2025 (data/StockOps_Data_2025.xlsx) thành các file data/*.csv mà `python database.py reset` nạp.

Chạy:  python scripts/nap_xlsx.py [đường dẫn xlsx]
Sau đó tắt server và chạy `python database.py reset`.

File Excel là nguồn: danh mục (sheet 02), PO (03), SO + phân bổ lô FEFO (04), lô (05), kiểm kê / hủy (07),
nhiệt độ ngày cuối năm (08). Những cột app cần mà Excel không có được suy ra theo quy tắc ghi ở từng hàm.
Ngày gốc = 31/12/2025: khi nạp, ngày đó thành hôm nay, mọi ngày khác dời theo.
Script tự đối chiếu sổ: tồn từng lô = đầu kỳ + nhập - xuất - hủy + điều chỉnh, lệch thì dừng, không ghi file nào.
"""
import csv
import re
import sys
from collections import defaultdict
from datetime import date, datetime
from pathlib import Path

import openpyxl

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
SRC = DATA / "StockOps_Data_2025.xlsx"
BASE = date(2025, 12, 31)   # ngày cuối của bộ dữ liệu -> thành "hôm nay" khi nạp

STORE = {"DRY": "dry", "CHL": "chilled", "FRZ": "frozen", "COS": "cosmetics"}
ROLE = {"admin": "admin", "nhap": "inbound", "luu": "storage", "soan": "picking", "xuat": "shipping"}
CHAN = {"Siêu thị lớn": "sieuthi", "Đại lý / Nhà hàng": "daily", "Tạp hóa nhỏ": "taphoa"}
UNLOAD = {"sieuthi": 40, "daily": 20, "taphoa": 10}   # phút dỡ hàng mặc định theo kênh (Excel không có)
FRAGILE = ("mì", "kem", "bánh")                        # bao bì mềm / dễ móp -> xếp tầng trên khi lên xe


def d(v):
    """Ô ngày của Excel -> 'YYYY-MM-DD'; ô không phải ngày (vd PO bị từ chối ghi '—') -> trống."""
    if isinstance(v, datetime):
        return v.date().isoformat()
    return v.isoformat() if isinstance(v, date) else ""


def sheet(wb, name):
    """Các dòng dữ liệu (bỏ dòng tiêu đề, bỏ dòng trống) của 1 sheet dạng bảng."""
    return [r for r in wb[name].iter_rows(min_row=2, values_only=True) if r[0] is not None]


def blocks(wb):
    """Sheet 02 có 4 bảng chồng nhau, mỗi bảng mở đầu bằng dòng '1. ...', '2. ...'. Trả về {số bảng: các dòng}."""
    out, cur = defaultdict(list), None
    for r in wb["02_Danh_Muc_Chuan"].iter_rows(values_only=True):
        if isinstance(r[0], str) and re.match(r"\d\. ", r[0]):
            cur, head = int(r[0][0]), True
            continue
        if cur and any(c is not None for c in r):
            if head:
                head = False   # dòng tên cột
                continue
            out[cur].append(r)
    return out


def ean(n):
    """Mã vạch EAN-13 giả (đầu 893 Việt Nam) cho SKU số n, có số kiểm tra đúng chuẩn."""
    s = f"8935217401{n:02d}"
    k = sum(int(c) * (3 if i % 2 else 1) for i, c in enumerate(s))
    return s + str((10 - k % 10) % 10)


def who(s):
    """'nhap01 - Lê Thị Hạnh' -> ('nhap01', 'Lê Thị Hạnh')."""
    u, _, name = (s or "").partition(" - ")
    return u.strip(), name.strip()


def build(wb):
    m = blocks(wb)
    zon = {r[0]: r for r in m[2]}
    out = {}

    # ---------- khu kho: nhiệt độ, độ ẩm hiện tại = số đo ngày 31/12 (sheet 08) ----------
    last = {r[3]: r for r in sheet(wb, "08_Cam_Bien_Nhiet_Do_Ngay") if d(r[0]) == BASE.isoformat()}
    out["zones"] = [["code", "name", "storage", "cap", "tmin", "tmax", "temp", "hum", "racks", "bays", "levels"]]
    for c, r in zon.items():
        bays, levels = map(int, re.findall(r"\d+", r[7]))   # '6 ô × 4 tầng'
        out["zones"].append([c, r[1], r[2], r[5], r[3], r[4], last[c][7], last[c][9], r[6], bays, levels])

    # ---------- SO: doanh thu 2025 từng SKU để xếp hạng ABC theo giá trị ----------
    sos = sheet(wb, "04_Xuat_Kho_SO")
    rev = defaultdict(int)
    for r in sos:
        rev[r[8]] += (r[12] or 0) * r[15]
    tot, acc, abc = sum(rev.values()), 0, {}
    for s in sorted(rev, key=rev.get, reverse=True):   # A: 80% doanh thu đầu, B: 15% kế, C: phần còn lại
        abc[s] = "A" if acc < 0.8 * tot else "B" if acc < 0.95 * tot else "C"
        acc += rev[s]

    # ---------- sản phẩm ----------
    out["products"] = [["sku", "name", "cat", "unit", "storage", "price", "safety", "supplier", "barcode", "pack", "dims",
                        "vol", "tmin", "tmax", "shelf", "fefo", "qc", "abc", "weight_kg", "fragile", "lead_days"]]
    for r in m[1]:
        sku, name, cat, unit, z, cost, _, _, safety, shelf, lead, kg, vol, sup = r
        pack = re.search(r"thùng (\d+)", name)
        st = STORE[z]
        out["products"].append([
            sku, name, cat, unit, st, cost, safety, sup, ean(int(sku[-3:])), pack.group(1) if pack else "", "",
            vol, zon[z][3], zon[z][4], shelf,
            max(3, round(shelf / 3)),                        # cảnh báo FEFO khi còn 1/3 hạn dùng
            1 if st in ("chilled", "frozen") else 0,         # hàng lạnh phải QC nhiệt độ khi nhập
            abc.get(sku, "C"), kg, 1 if name.lower().startswith(FRAGILE) else 0, lead])

    # ---------- đội xe ----------
    out["vehicles"] = [["plate", "driver", "kind", "cap_qty", "cap_kg", "cap_m3", "cost_trip"]]
    for r in m[4]:
        if r[0] and re.match(r"\d\d[A-Z]-", str(r[0])):
            out["vehicles"].append([r[0], r[1], "cold" if "lạnh" in r[2] else "dry", r[3], r[4], r[5], r[6]])

    # ---------- tài khoản: mọi người có tên trong sheet 03, 07; giữ người soạn / xuất của bộ cũ ----------
    names = {}
    for r in sheet(wb, "03_Nhap_Kho_PO"):
        names.setdefault(*who(r[22]))
    for r in sheet(wb, "07_Kiem_Ke_Hao_Hut_RTV"):
        names.setdefault(*who(r[17]))
        names.setdefault(*who(r[18]))
    old = DATA / "users.csv"
    if old.exists():
        with old.open(encoding="utf-8-sig") as f:
            for r in csv.DictReader(f):
                names.setdefault(r["username"], r["name"])
    out["users"] = [["username", "name", "role", "active", "created_at"]]
    order = list(ROLE)
    for u in sorted(names, key=lambda u: (order.index(re.sub(r"\d+$", "", u)), u)):
        out["users"].append([u, names[u], ROLE[re.sub(r"\d+$", "", u)], 1, "2025-01-01"])

    # ---------- khách hàng ----------
    out["customers"] = [["name", "channel", "min_shelf_pct", "route_zone", "unload_min"]]
    cus = {}
    for r in m[3]:
        cus[r[1]] = (r[2], round(r[4] * 100), r[5])
        out["customers"].append([r[1], r[2], round(r[4] * 100), r[5], UNLOAD[r[2]]])

    # ---------- lô ----------
    lots = sheet(wb, "05_Lo_Hang_Ton_Kho")
    bid, end = {}, {}
    out["batches"] = [["id", "sku", "batch_no", "exp", "qty", "reserved", "zone", "bin", "q_status", "received_at"]]
    for i, r in enumerate(lots, start=1):
        no, src, sku, _, z, b = r[:6]
        qty = r[9] + r[10] - r[11] - r[12] + r[13]   # = cột 'Tồn cuối 31/12/2025' (Excel để công thức)
        bid[no], end[no] = i, qty
        out["batches"].append([i, sku, no, d(r[8]), qty, 0, z, int(b.split("-")[1]), "ok", d(r[7])])

    # ---------- PO ----------
    pos = sheet(wb, "03_Nhap_Kho_PO")
    rej = {r[4]: r[15] for r in sheet(wb, "07_Kiem_Ke_Hao_Hut_RTV") if r[3].startswith("RTV")}
    qc = {r[0]: r[16] for r in out["products"][1:]}
    out["pos"] = [["po_no", "sku", "qty", "eta", "status", "recv", "dmg", "plan_status", "asn_no", "asn_exp", "asn_batch",
                   "need_qc", "dock", "slot_time", "plate", "reject_reason"]]
    for r in pos:
        ok = r[23] != "Từ chối toàn bộ (RTV)"
        st = "received" if ok else "rejected"
        out["pos"].append([r[0], r[5], r[10], d(r[2]), st, r[10] - r[11], r[11], st, r[9], d(r[16]), r[15] if ok else "",
                           qc[r[5]], r[17], r[18], r[19], "" if ok else rej.get(r[0], "Từ chối toàn bộ tại Dock")])

    # ---------- SO + picks (phân bổ lô FEFO dạng 'L2406(1), L2406B(39)') ----------
    out["sos"] = [["id", "so_no", "customer", "sku", "qty", "due", "status", "plate", "on_time", "channel",
                   "min_shelf_pct", "route_zone", "audit_status", "audit_note"]]
    out["picks"] = [["so_id", "batch_id", "qty", "released"]]
    outs = []   # (ngày, sku, lô, -sl, mã SO)
    for i, r in enumerate(sos, start=1):
        done = r[24] == "Đã giao"
        ch, pct, _ = cus.get(r[4], (CHAN[r[5]], round(r[7] * 100), r[6]))
        late = r[23] == "Trễ hạn SLA"
        out["sos"].append([i, r[0], r[4], r[8], r[12] if done else r[11], d(r[2]),
                           "delivered" if done else "cancelled", r[21] or "", (0 if late else 1) if done else "",
                           ch, pct, r[6], "approved" if done else "returned", "" if done and not late else r[25]])
        for no, q in re.findall(r"([A-Z0-9]+)\((\d+)\)", r[13] or ""):
            out["picks"].append([i, bid[no], int(q), 0])
            outs.append((d(r[2]), r[8], no, -int(q), r[0]))

    # ---------- sổ giao dịch ----------
    tx = []   # (thời điểm, loại, sku, lô, sl, ghi chú, người)
    recv = {r[15]: r for r in pos if r[23] != "Từ chối toàn bộ (RTV)"}
    for r in lots:
        no, src, sku, z, b = r[0], r[1], r[2], r[4], r[5]
        if r[9]:
            tx.append(("2025-01-01T07:00:00", "IN", sku, no, r[9], f"Tồn đầu kỳ vào {b}", ""))
        if r[10]:
            p = recv[no]
            tx.append((d(p[3]) + "T08:00:00", "IN", sku, no, r[10], f"Nhận {p[0]} vào {b}", who(p[22])[0]))
    for day_, sku, no, q, so in outs:
        tx.append((day_ + "T14:00:00", "OUT", sku, no, q, f"Xuất cho {so}", ""))
    for r in sheet(wb, "07_Kiem_Ke_Hao_Hut_RTV"):
        if r[3] == "HUY_HET_HAN":
            tx.append((d(r[1]) + "T16:00:00", "ADJ", r[5], r[4], r[11], f"Hủy hết hạn: {r[15]}", who(r[17])[0]))
        elif r[3] == "KIEM_KE_DINH_KY" and r[11]:
            tx.append((d(r[1]) + "T15:00:00", "ADJ", r[5], r[4], r[11], f"Kiểm kê: {r[15]}", who(r[17])[0]))
    tx.sort(key=lambda t: (t[0], {"IN": 0, "ADJ": 1, "OUT": 2}[t[1]]))
    out["txs"] = [["ts", "kind", "sku", "batch_no", "qty", "note", "batch_id", "who"]]
    led = defaultdict(int)
    for t in tx:
        led[t[3]] += t[4]
        out["txs"].append([*t[:6], bid[t[3]], t[6]])

    # ---------- đối chiếu: sổ phải cộng ra đúng tồn cuối từng lô ----------
    bad = [f"{no}: sổ {led[no]} ≠ tồn {q}" for no, q in end.items() if led[no] != q]
    if bad:
        raise SystemExit("Sổ giao dịch không khớp tồn lô, không ghi file:\n  " + "\n  ".join(bad[:20]))
    return out


def main():
    src = Path(sys.argv[1]) if len(sys.argv) > 1 else SRC
    out = build(openpyxl.load_workbook(src))
    for t, rows in out.items():
        with (DATA / f"{t}.csv").open("w", encoding="utf-8-sig", newline="") as f:
            csv.writer(f).writerows(rows)
        print(f"{t}.csv: {len(rows) - 1} dòng")
    (DATA / "ngay_goc.txt").write_text(BASE.isoformat() + "\n", encoding="utf-8")
    print(f"ngay_goc.txt: {BASE}  ->  chạy `python database.py reset` để nạp")


if __name__ == "__main__":
    main()
