"""Engine nghiệp vụ & thuật toán cho Nhóm 2 (Storage & Inventory: CV1–CV5).

Toàn bộ thuật toán đều xác định (deterministic), đọc dữ liệu thật từ SQLite và
chỉ trả về đề xuất/phân tích để con người xác nhận trước khi ghi kho.
"""
import math
from collections import defaultdict
from datetime import date

from .core import shelf_pct, stock_by_sku, zone_bins, zone_used
from .db import day, rows, today


def bin_coords(bin_no, z):
    """Đổi số ô -> (dãy chữ, ô, tầng) khớp công thức layout 3D."""
    i = bin_no - 1
    rack = i // (z["bays"] * z["levels"]) + 1
    bay = (i // z["levels"]) % z["bays"] + 1
    level = (i % z["levels"]) + 1
    return chr(64 + rack), bay, level


# ---------- CV1: Slotting (ràng buộc cứng + ABC + COI + Golden Zone + FEFO) ----------
def pick_freq_by_sku(con):
    """Tần suất dòng lấy hàng (pick lines / xuất kho) của từng SKU."""
    freq = defaultdict(int)
    for r in rows(con, "SELECT product_id, COUNT(*) AS n FROM txs WHERE kind='OUT' GROUP BY product_id"):
        freq[r["product_id"]] += r["n"]
    for r in rows(con, "SELECT b.product_id, COUNT(*) AS n FROM picks k JOIN batches b ON b.id=k.batch_id GROUP BY b.product_id"):
        freq[r["product_id"]] += r["n"]
    return freq


def value_abc(con):
    """ABC theo GIÁ TRỊ, lấy từ cột products.abc của danh mục FMCG (009_fmcg). Dùng cho kiểm kê và ABC-XYZ.
    Khác abc_class_map (ABC theo TẦN SUẤT LẤY, dùng xếp ô kệ, tài liệu Lưu kho CV1). SKU chưa có cột abc thì
    lấy tạm hạng theo tần suất."""
    freq = abc_class_map(con)
    return {r["id"]: r["abc"] or freq.get(r["id"], {"abc": "C"})["abc"] for r in rows(con, "SELECT id, abc FROM products")}


def abc_class_map(con):
    """Phân loại ABC theo tần suất lấy hàng (pick lines), không theo doanh thu (tài liệu Lưu kho CV1, xếp ô kệ)."""
    freq = pick_freq_by_sku(con)
    ps = rows(con, "SELECT id, sku FROM products")
    ranked = sorted(ps, key=lambda p: freq.get(p["id"], 0), reverse=True)
    tot = sum(max(1, freq.get(p["id"], 0)) for p in ranked) or 1
    acc, out = 0, {}
    for p in ranked:
        f = max(1, freq.get(p["id"], 0))
        acc += f
        pct = acc / tot
        cls = "A" if pct <= 0.60 else ("B" if pct <= 0.85 else "C")
        out[p["id"]] = {"abc": cls, "freq": freq.get(p["id"], 0)}
    return out


def _clamp_float(v, default, lo, hi):
    try:
        x = float(v) if v is not None and v != "" and not isinstance(v, bool) else default
    except (TypeError, ValueError):
        x = default
    return round(max(lo, min(hi, x)), 2)


def _clamp_int(v, default, lo, hi):
    try:
        x = int(v) if v is not None and v != "" and not isinstance(v, bool) else default
    except (TypeError, ValueError):
        x = default
    return max(lo, min(hi, x))


def slotting_recommend(con, product_id, qty, exp_str="", params=None):
    """Lọc ràng buộc cứng (nhiệt độ, tương thích, sức chứa, giới hạn tầng) rồi chấm điểm theo bộ công thức của Nhóm 2
    (ABC tần suất lấy + Golden Zone + FEFO cận hạn + Tải trọng/Dễ vỡ + COI), cho phép Nhóm 2 tinh chỉnh trọng số/ngưỡng."""
    p = con.execute("SELECT *, COALESCE(shelf, 180) AS shelf_days, COALESCE(vol, 0.04) AS vol_m3 FROM products WHERE id=?",
                    (product_id,)).fetchone()
    if not p:
        raise ValueError("Không tìm thấy sản phẩm")

    cfg = params if isinstance(params, dict) else {}
    pref_zone = str(cfg.get("prefer_zone") or "").strip().upper()
    zs = rows(con, "SELECT * FROM zones WHERE storage=? ORDER BY code", (p["storage"],))
    if not zs:
        raise ValueError("Không có khu phù hợp điều kiện bảo quản")
    if pref_zone:
        zs_filt = [z for z in zs if z["code"] == pref_zone]
        if not zs_filt:
            raise ValueError(f"Khu {pref_zone} không phù hợp điều kiện bảo quản của {p['sku']}")
        zs = zs_filt

    w_abc = _clamp_float(cfg.get("w_abc"), 1.0, 0.0, 3.0)
    w_fefo = _clamp_float(cfg.get("w_fefo"), 1.0, 0.0, 3.0)
    w_weight = _clamp_float(cfg.get("w_weight"), 1.0, 0.0, 3.0)
    w_coi = _clamp_float(cfg.get("w_coi"), 1.0, 0.0, 3.0)
    def_fefo = int(p["fefo"]) if p["fefo"] is not None else 45
    fefo_days = _clamp_int(cfg.get("fefo_days"), max(1, def_fefo), 1, 365)
    heavy_kg = _clamp_float(cfg.get("heavy_kg"), 9.0, 1.0, 50.0)
    max_level = _clamp_int(cfg.get("max_level"), 0, 0, 10)   # 0 = cho phép mọi tầng kệ
    pref_rack = str(cfg.get("prefer_rack") or "").strip().upper()[:1]
    top_n = _clamp_int(cfg.get("top_n"), 5, 1, 20)

    abc_info = abc_class_map(con).get(p["id"], {"abc": "C", "freq": 1})
    freq = max(1, abc_info["freq"])
    vol_tot = round(p["vol_m3"] * max(1, qty), 3)
    coi = round(vol_tot / freq, 4)
    try:
        left_days = (date.fromisoformat(exp_str) - today()).days if exp_str else p["shelf_days"]
    except ValueError:
        left_days = p["shelf_days"]
    near_exp = left_days <= fefo_days

    valid_zones = []
    zone_errors = []
    for z in zs:
        free_c = z["cap"] - zone_used(con, z["code"])
        if qty <= free_c:
            valid_zones.append((z, free_c))
        else:
            zone_errors.append(f"{z['name']} chỉ còn trống {free_c} thùng, không đủ chứa {qty} thùng")

    primary_z = valid_zones[0][0] if valid_zones else zs[0]
    total_free_cap = sum(fc for _, fc in valid_zones)
    if not valid_zones:
        return {
            "product": dict(p), "zone": dict(primary_z), "ok": False,
            "error": "; ".join(zone_errors),
            "suggestions": [], "all_bins": [],
        }

    cands = []
    rack_set = set()
    max_z_lvl = max(z["levels"] for z, _ in valid_zones)
    for z, free_c in valid_zones:
        occupied = {r["bin"] for r in rows(con, "SELECT bin FROM batches WHERE zone=? AND (qty>0 OR locked=1)", (z["code"],))}
        total_bins = zone_bins(z)
        for b in range(1, total_bins + 1):
            if b in occupied:
                continue
            rack_ch, bay, level = bin_coords(b, z)
            rack_set.add(rack_ch)
            if max_level > 0 and level > max_level:
                continue
            if pref_rack and rack_ch != pref_rack:
                continue
            # Golden Zone: tầng 1-2 và ô gần cửa xuất (bay nhỏ, dãy đầu)
            dist = (ord(rack_ch) - 65) * 3 + bay + (level - 1) * 2
            s_abc, s_safe, s_fefo, p_coi = 0.0, 0.0, 0.0, 0.0
            reasons = [f"Chuẩn nhiệt độ {z['tmin']:g}..{z['tmax']:g}°C ({z['code']})"]

            if abc_info["abc"] == "A":
                s_abc = max(0.0, 25.0 - dist * 2) + (12.0 if level <= 2 else 0.0)
                if level <= 2:
                    reasons.append("Nhóm A (xuất nhanh) → ưu tiên Golden Zone tầng thấp")
            elif abc_info["abc"] == "B":
                s_abc = float(max(0, 15 - abs(level - 2) * 5 - bay))
                reasons.append("Nhóm B → vị trí cân bằng quãng đường")
            else:
                s_abc = float(level * 3)   # nhóm C nhường vị trí đẹp cho nhóm A
                reasons.append("Nhóm C → tầng cao nhường Golden Zone cho hàng quay nhanh")
            s_abc = round(s_abc * w_abc, 1)

            if p["weight_kg"] >= heavy_kg:
                if level == 1:
                    s_safe += 15.0 * w_weight
                    reasons.append(f"Hàng nặng ({p['weight_kg']}kg ≥ {heavy_kg:g}kg) → ưu tiên Tầng 1 chịu lực")
                elif level >= 3:
                    s_safe -= (level - 2) * 5.0 * w_weight
            if p["fragile"]:
                if level <= 2:
                    s_safe += 8.0 * w_weight
                    reasons.append("Hàng dễ vỡ/móp → hạn chế nâng lên tầng cao")
                else:
                    s_safe -= 6.0 * w_weight
            s_safe = round(s_safe, 1)

            if near_exp:
                if level == 1 and bay <= 2:
                    s_fefo = round(22.0 * w_fefo, 1)
                    reasons.append(f"FEFO cận hạn ({left_days}≤{fefo_days} ngày) → mặt trước dễ lấy")
                else:
                    s_fefo = round(-(level - 1) * 8.0 * w_fefo, 1)

            if coi > 1.5 and bay == 1 and level == 1 and not near_exp:
                p_coi = round(6.0 * w_coi, 1)
                reasons.append(f"COI cao ({coi}) → nhường ô đầu cho hàng gọn xuất nhanh")

            score = round(100.0 + s_abc + s_safe + s_fefo - p_coi, 1)
            cands.append({
                "zone": z["code"], "zone_name": z["name"], "bin": b, "loc": f"{z['code']}-{b:02d}",
                "rack": rack_ch, "bay": bay, "level": level,
                "spot": f"Dãy {rack_ch} · Ô {bay} · Tầng {level}",
                "dist": dist, "score": score,
                "breakdown": {
                    "base": 100.0, "abc_golden": s_abc, "weight_fragile": s_safe,
                    "fefo": s_fefo, "coi_penalty": -p_coi,
                },
                "reasons": reasons[:4],
            })

    cands.sort(key=lambda x: (-x["score"], x["zone"], x["bin"]))
    applied = {
        "w_abc": w_abc, "w_fefo": w_fefo, "w_weight": w_weight, "w_coi": w_coi,
        "fefo_days": fefo_days, "heavy_kg": heavy_kg, "max_level": max_level,
        "prefer_rack": pref_rack, "prefer_zone": pref_zone,
    }
    if not cands:
        return {
            "product": dict(p), "zone": dict(primary_z), "ok": False,
            "error": "Không còn ô kệ trống nào thỏa điều kiện lọc tầng/dãy bạn đang chọn — hãy nới giới hạn tầng hoặc dãy kệ.",
            "abc": abc_info["abc"], "freq": abc_info["freq"], "vol_total": vol_tot, "coi": coi,
            "left_days": left_days, "near_exp": near_exp, "free_cap": total_free_cap,
            "racks": sorted(rack_set), "max_zone_level": max_z_lvl, "zones": [dict(z) for z, _ in valid_zones],
            "applied_params": applied, "suggestions": [], "all_bins": [],
        }

    return {
        "product": dict(p), "zone": dict(primary_z), "ok": True,
        "abc": abc_info["abc"], "freq": abc_info["freq"], "vol_total": vol_tot, "coi": coi,
        "left_days": left_days, "near_exp": near_exp, "free_cap": total_free_cap,
        "racks": sorted(rack_set), "max_zone_level": max_z_lvl, "zones": [dict(z) for z, _ in valid_zones],
        "applied_params": applied,
        "suggestions": cands[:top_n],
        "all_bins": [{"loc": c["loc"], "zone": c["zone"], "bin": c["bin"], "spot": c["spot"],
                      "rack": c["rack"], "level": c["level"], "score": c["score"]} for c in cands[:240]],
    }


def capacity_and_reslot(con, params=None):
    """Phân tích sức chứa, honeycombing và đề xuất Re-slotting theo ngưỡng do Nhóm 2 thiết lập (mặc định ROI >= 1.5)."""
    cfg = params if isinstance(params, dict) else {}
    min_roi = _clamp_float(cfg.get("min_roi"), 1.5, 0.5, 10.0)
    fefo_lim = _clamp_int(cfg.get("reslot_fefo_days"), 30, 3, 180)
    move_cost = _clamp_float(cfg.get("move_cost"), 18.0, 5.0, 200.0)
    tgt_lvl = _clamp_int(cfg.get("target_max_level"), 1, 1, 3)

    zs = rows(con, "SELECT * FROM zones ORDER BY code")
    abc_map = abc_class_map(con)
    zone_stats, reslots = [], []

    for z in zs:
        used_qty = zone_used(con, z["code"])
        tbins = zone_bins(z)
        bs = rows(con, """SELECT b.*, p.sku, p.name, COALESCE(p.vol, 0.04) AS vol_m3, COALESCE(p.shelf, 180) AS shelf_days, p.weight_kg
                          FROM batches b JOIN products p ON p.id=b.product_id
                          WHERE b.zone=? AND b.qty>0 ORDER BY b.bin""", (z["code"],))
        used_bins = {b["bin"] for b in bs}
        locked_bins = {r["bin"] for r in rows(con, "SELECT bin FROM batches WHERE zone=? AND locked=1", (z["code"],))}
        busy_bins = used_bins | locked_bins
        max_bin = max(used_bins) if used_bins else 0
        honeycomb = sum(1 for i in range(1, max_bin) if i not in used_bins)
        vol_used = round(sum(b["qty"] * b["vol_m3"] for b in bs), 2)
        vol_cap = round(z["cap"] * 0.035, 1)
        pct = round(used_qty / z["cap"] * 100, 1) if z["cap"] else 0
        bin_pct = round(len(used_bins) / tbins * 100, 1) if tbins else 0
        # Kho lạnh cần chừa khoảng lưu thông khí nên ngưỡng cảnh báo chặt hơn (80%)
        warn_at = 80 if z["storage"] in ("chilled", "frozen") else 85
        all_free = []
        for i in range(1, tbins + 1):
            if i not in busy_bins:
                rk, by, lv = bin_coords(i, z)
                all_free.append({"bin": i, "loc": f"{z['code']}-{i:02d}", "spot": f"Dãy {rk} · Ô {by} · Tầng {lv}", "level": lv, "bay": by})
        zone_stats.append({
            "code": z["code"], "name": z["name"], "storage": z["storage"],
            "used_qty": used_qty, "cap_qty": z["cap"], "pct": pct,
            "used_bins": len(used_bins), "total_bins": tbins, "bin_pct": bin_pct,
            "vol_used": vol_used, "vol_cap": vol_cap, "honeycomb": honeycomb,
            "temp": z["temp"], "hum": z["hum"], "tmin": z["tmin"], "tmax": z["tmax"],
            "temp_ok": z["tmin"] <= z["temp"] <= z["tmax"],
            "overload_warn": pct >= warn_at,
            "free_bins_list": all_free[:60],
        })
        # Tìm ứng viên Re-slotting (lô cận hạn ở tầng cao hoặc nhóm A ở xa)
        free_front = [x for x in all_free if x["level"] <= tgt_lvl]
        used_targets = set()
        for b in bs:
            if b["locked"]:
                continue
            avail_front = [x for x in free_front if x["bin"] not in used_targets]
            if not avail_front:
                break
            rk_old, bay, level = bin_coords(b["bin"], z)
            left = (date.fromisoformat(b["exp"]) - today()).days
            info = abc_map.get(b["product_id"], {"abc": "C", "freq": 1})
            if (0 <= left <= fefo_lim and level > tgt_lvl) or (info["abc"] == "A" and level >= max(2, tgt_lvl + 1)):
                cand = avail_front[0]
                target = cand["bin"]
                t_rack, t_bay, t_lvl = bin_coords(target, z)
                d_old = bay * 2.7 + level * 4.0
                d_new = t_bay * 2.7 + t_lvl * 4.0
                freq = max(3, info["freq"])
                saving = max(12.0, round(max(1.0, d_old - d_new) * freq * 14, 1))
                roi = round(saving / move_cost, 2)
                if roi >= min_roi:
                    used_targets.add(target)
                    reslots.append({
                        "batch_id": b["id"], "sku": b["sku"], "name": b["name"], "batch_no": b["batch_no"],
                        "qty": b["qty"], "exp": b["exp"], "left_days": left, "abc": info["abc"],
                        "from_zone": z["code"], "from_bin": b["bin"],
                        "from_loc": f"{z['code']}-{b['bin']:02d}",
                        "from_spot": f"Dãy {rk_old} · Ô {bay} · Tầng {level}",
                        "to_zone": z["code"], "to_bin": target,
                        "to_loc": f"{z['code']}-{target:02d}",
                        "to_spot": f"Dãy {t_rack} · Ô {t_bay} · Tầng {t_lvl}",
                        "saving": saving, "move_cost": move_cost, "roi": roi,
                        "alt_bins": avail_front[:6],
                        "reason": f"Lô cận hạn ({left}≤{fefo_lim} ngày) đang ở tầng {level}" if left <= fefo_lim else f"Nhóm A ở tầng {level}, dời về Golden Zone",
                    })
    return {
        "zones": zone_stats, "reslots": reslots,
        "applied_params": {"min_roi": min_roi, "reslot_fefo_days": fefo_lim, "move_cost": move_cost, "target_max_level": tgt_lvl},
    }


# ---------- CV2: Dự báo nhu cầu (Syntetos-Boylan ADI/CV², so Naive), ROP, SS, EOQ ----------
def _mean(xs):
    return sum(xs) / len(xs) if xs else 0.0


def _std(xs):
    if len(xs) < 2:
        return 0.0
    m = _mean(xs)
    return math.sqrt(sum((x - m) ** 2 for x in xs) / len(xs))


def _pct_to_z(pct, default_z):
    """Đổi mức phục vụ mục tiêu (%) sang hệ số Z-score phân phối chuẩn cho công thức tồn an toàn SS."""
    table_z = [(80, 0.84), (85, 1.04), (90, 1.28), (93, 1.48), (95, 1.65), (97, 1.88), (98, 2.05), (99, 2.33), (99.5, 2.58)]
    if pct is None:
        return default_z
    best = min(table_z, key=lambda kv: abs(kv[0] - pct))
    return best[1]


def demand_and_replenishment(con, params=None):
    """Dự báo nhu cầu theo SKU, so với baseline Naive, tính Inventory Position, ROP, SS, DOC và đề xuất lượng yêu cầu mua.
    Cho phép Nhóm 2 tinh chỉnh khung lịch sử, ép/chọn mô hình dự báo, mức phục vụ mục tiêu (SL%), ngày dự trữ mục tiêu và EOQ."""
    cfg = params if isinstance(params, dict) else {}
    horizon = _clamp_int(cfg.get("horizon"), 14, 7, 30)
    raw_ovr = str(cfg.get("model_override") or "auto").strip()
    model_ovr = raw_ovr if raw_ovr in ("auto", "WMA", "Holt-damped", "Croston", "Naive") else "auto"
    sl_a = _clamp_float(cfg.get("sl_a"), 98.0, 80.0, 99.5)
    sl_b = _clamp_float(cfg.get("sl_b"), 95.0, 80.0, 99.5)
    sl_c = _clamp_float(cfg.get("sl_c"), 90.0, 80.0, 99.5)
    cover_days = _clamp_int(cfg.get("cover_days"), 7, 1, 45)
    order_cost = _clamp_int(cfg.get("order_cost"), 350000, 50000, 5000000)
    hold_rate = _clamp_float(cfg.get("hold_rate"), 18.0, 5.0, 60.0) / 100.0

    days = [day(i - horizon + 1) for i in range(horizon)]
    out_map = defaultdict(lambda: defaultdict(int))
    for r in rows(con, "SELECT product_id, substr(ts,1,10) AS d, SUM(ABS(qty)) AS q FROM txs WHERE kind='OUT' AND substr(ts,1,10)>=? GROUP BY product_id, d", (days[0],)):
        out_map[r["product_id"]][r["d"]] += r["q"]

    in_po = {r["product_id"]: r["q"] for r in rows(con, "SELECT product_id, COALESCE(SUM(qty),0) AS q FROM pos WHERE status='pending' GROUP BY product_id")}
    res_map = {r["product_id"]: r["q"] for r in rows(con, "SELECT product_id, COALESCE(SUM(reserved),0) AS q FROM batches GROUP BY product_id")}
    fefo_map = {r["id"]: (r["fefo"] if r["fefo"] is not None else 45) for r in rows(con, "SELECT id, fefo FROM products")}
    z_free = {}
    for z in rows(con, "SELECT * FROM zones"):
        z_free[z["storage"]] = z_free.get(z["storage"], 0) + max(0, z["cap"] - zone_used(con, z["code"]))

    abc_map = abc_class_map(con)
    z_val = {"A": _pct_to_z(sl_a, 2.05), "B": _pct_to_z(sl_b, 1.65), "C": _pct_to_z(sl_c, 1.28)}
    items = []

    for p in stock_by_sku(con):
        series = [out_map[p["id"]].get(d, 0) for d in days]
        nz = [x for x in series if x > 0]
        # Syntetos-Boylan: ADI & CV²
        if nz:
            adi = round(len(series) / len(nz), 2)
            m_nz = _mean(nz)
            cv2 = round((_std(nz) / m_nz) ** 2, 2) if m_nz > 0 else 0.0
        else:
            adi, cv2 = float(horizon), 0.0

        if adi < 1.32 and cv2 < 0.49:
            sb_cls, model_pref = "Smooth (Ổn định)", "WMA"
        elif adi < 1.32:
            sb_cls, model_pref = "Erratic (Thất thường)", "Holt-damped"
        elif cv2 < 0.49:
            sb_cls, model_pref = "Intermittent (Gián đoạn)", "Croston"
        else:
            sb_cls, model_pref = "Lumpy (Rời rạc)", "Croston"

        # Dự báo của cả 4 mô hình để Nhóm 2 so sánh trực quan và quyết định
        w5 = list(range(1, len(series[-5:]) + 1))
        pred_wma = round(sum(a * b for a, b in zip(series[-5:], w5)) / sum(w5), 1) if w5 else 0.0
        pred_holt = round(max(0.0, _mean(series[-5:]) * 0.7 + _mean(series) * 0.3), 1)
        pred_croston = round((_mean(nz) / adi), 1) if nz and adi > 0 else 0.0
        pred_naive = round(float(series[-1] if series[-1] > 0 else _mean(series)), 1)
        model_preds = {"WMA": pred_wma, "Holt-damped": pred_holt, "Croston": pred_croston, "Naive": pred_naive}

        # Rolling backtest trên 4 ngày cuối: so mô hình ứng viên với Naive baseline
        eval_n = min(4, max(2, len(series) // 3))
        naive_err, cand_err = [], []
        active_pref = model_pref if model_ovr in ("auto", "Naive") else model_ovr
        for t in range(len(series) - eval_n, len(series)):
            hist = series[:t]
            actual = series[t]
            naive_pred = hist[-1] if hist else 0
            if active_pref == "WMA":
                w = list(range(1, len(hist[-5:]) + 1))
                cand_pred = sum(a * b for a, b in zip(hist[-5:], w)) / sum(w) if w else 0
            elif active_pref == "Holt-damped":
                alpha, beta, phi = 0.4, 0.2, 0.8
                lvl, tr = float(hist[0]), 0.0
                for v in hist[1:]:
                    prev = lvl
                    lvl = alpha * v + (1 - alpha) * (lvl + phi * tr)
                    tr = beta * (lvl - prev) + (1 - beta) * phi * tr
                cand_pred = max(0.0, lvl + phi * tr)
            else:
                h_nz = [x for x in hist if x > 0]
                cand_pred = (_mean(h_nz) / (len(hist) / len(h_nz))) if h_nz else 0.0
            naive_err.append(abs(actual - naive_pred))
            cand_err.append(abs(actual - cand_pred))

        mae_naive = round(_mean(naive_err), 1)
        mae_cand = round(_mean(cand_err), 1)
        if model_ovr != "auto":
            chosen = "Naive (Baseline)" if model_ovr == "Naive" else f"{model_ovr} (Nhóm 2 chọn)"
            d_day = model_preds[model_ovr]
        elif mae_cand <= mae_naive and sum(series) > 0:
            chosen = model_pref
            d_day = model_preds[model_pref]
        else:
            chosen = "Naive (Baseline)"
            d_day = pred_naive
        # Nếu chưa đủ lịch sử xuất (SKU mới / chưa xuất), ước lượng nền tối thiểu từ safety/10
        if d_day <= 0:
            d_day = max(2.0, round(p["safety"] / 10.0, 1))
            chosen = "Ước lượng nền (ít lịch sử)"
        d_day = round(d_day, 1)

        sigma_d = _std(series) or (d_day * 0.25)
        lead = p["lead_days"] or 2
        abc = abc_map.get(p["id"], {"abc": "B"})["abc"]
        ss_calc = int(math.ceil(z_val[abc] * sigma_d * math.sqrt(lead)))
        ss = max(p["safety"], ss_calc)
        rop = int(math.ceil(d_day * lead + ss))
        annual_d = d_day * 365
        h_cost = max(1000, p["price"] * hold_rate)
        eoq = int(round(math.sqrt(2 * annual_d * order_cost / h_cost))) if annual_d > 0 else p["safety"]

        incoming = in_po.get(p["id"], 0)
        reserved = res_map.get(p["id"], 0)
        inv_pos = p["av"] + incoming
        doc = round(p["av"] / d_day, 1) if d_day > 0 else 999.0

        if p["av"] < ss:
            alert = "crit"
            alert_lbl = "Khẩn (dưới SS)"
        elif inv_pos < rop and doc < lead:
            alert = "high"
            alert_lbl = "Đỏ (DOC < Lead time)"
        elif inv_pos <= rop:
            alert = "warn"
            alert_lbl = "Vàng (Chạm ROP)"
        else:
            alert = "ok"
            alert_lbl = "Xanh (An toàn)"

        # Lượng đề xuất mua Q = max(0, Target - InvPos), làm tròn bội 10, chặn bởi sức chứa khu & hạn dùng
        target = max(rop + eoq // 2, int(round(d_day * (lead + cover_days) + ss)))
        raw_q = max(0, target - inv_pos)
        cap_free = z_free.get(p["storage"], 0)
        shelf_cap = int(d_day * max(3, p["shelf_days"] - 7))
        rec_q = min(raw_q, cap_free, shelf_cap)
        rec_q = int(math.ceil(rec_q / 10.0) * 10) if rec_q > 0 else 0
        if rec_q > cap_free:
            rec_q = cap_free
        cap_note = ""
        if raw_q > cap_free:
            cap_note = f"Chặn bởi sức chứa trống ({cap_free} thùng)"
        elif raw_q > shelf_cap:
            cap_note = f"Chặn bởi HSD ({p['shelf_days']} ngày)"

        items.append({
            "product_id": p["id"], "sku": p["sku"], "name": p["name"], "storage": p["storage"],
            "abc": abc, "adi": adi, "cv2": cv2, "sb_class": sb_cls,
            "model": chosen, "mae_model": mae_cand, "mae_naive": mae_naive,
            "model_candidates": model_preds,
            "forecast_day": d_day, "forecast_7d": int(round(d_day * 7)),
            "av": p["av"], "incoming": incoming, "reserved": reserved, "inv_pos": inv_pos,
            "lead_days": lead, "base_safety": p["safety"], "fefo_days": fefo_map.get(p["id"], 45),
            "safety": ss, "ss_stat": ss_calc, "rop": rop, "eoq": eoq, "target_stock": target, "doc": doc,
            "alert": alert, "alert_lbl": alert_lbl, "rec_qty": rec_q, "cap_note": cap_note,
        })

    rank = {"crit": 0, "high": 1, "warn": 2, "ok": 3}
    items.sort(key=lambda x: (rank[x["alert"]], x["doc"]))
    return items


# ---------- CV3: Kiểm kê ABC Risk-based & Luật RCA ----------
def cycle_count_risk(con, params=None):
    """Chấm điểm rủi ro kiểm kê theo 6 yếu tố (cho phép Nhóm 2 tinh chỉnh trọng số và ngưỡng lọc ưu tiên)."""
    cfg = params if isinstance(params, dict) else {}
    rw_val = _clamp_float(cfg.get("rw_val"), 25.0, 0.0, 100.0)
    rw_freq = _clamp_float(cfg.get("rw_freq"), 20.0, 0.0, 100.0)
    rw_err = _clamp_float(cfg.get("rw_err"), 15.0, 0.0, 100.0)
    rw_exp = _clamp_float(cfg.get("rw_exp"), 15.0, 0.0, 100.0)
    rw_frag = _clamp_float(cfg.get("rw_frag"), 10.0, 0.0, 100.0)
    rw_ops = _clamp_float(cfg.get("rw_ops"), 15.0, 0.0, 100.0)
    min_risk = _clamp_float(cfg.get("min_risk"), 0.0, 0.0, 95.0)
    w_sum = (rw_val + rw_freq + rw_err + rw_exp + rw_frag + rw_ops) or 100.0

    bs = rows(con, """SELECT b.*, p.sku, p.name, p.price, p.fragile, COALESCE(p.shelf, 180) AS shelf_days
                      FROM batches b JOIN products p ON p.id=b.product_id
                      WHERE b.qty>0 AND b.zone IS NOT NULL AND b.bin IS NOT NULL""")
    if not bs:
        return []
    freq_map = pick_freq_by_sku(con)
    adj_map = {r["batch_no"]: r["n"] for r in rows(con, "SELECT batch_no, COUNT(*) AS n FROM txs WHERE kind='ADJ' GROUP BY batch_no")}
    ops_map = {r["batch_no"]: r["n"] for r in rows(con, "SELECT batch_no, COUNT(*) AS n FROM txs GROUP BY batch_no")}

    max_val = max((b["qty"] * b["price"] for b in bs), default=1) or 1
    max_freq = max((freq_map.get(b["product_id"], 0) for b in bs), default=1) or 1
    max_err = max((adj_map.get(b["batch_no"], 0) for b in bs), default=1) or 1
    max_ops = max((ops_map.get(b["batch_no"], 0) for b in bs), default=1) or 1
    abc_map = value_abc(con)   # kiểm kê ABC: hạng theo giá trị của danh mục

    out = []
    for b in bs:
        val = b["qty"] * b["price"]
        left = (date.fromisoformat(b["exp"]) - today()).days
        val_n = val / max_val
        freq_n = freq_map.get(b["product_id"], 0) / max_freq
        err_n = adj_map.get(b["batch_no"], 0) / max_err
        exp_n = 1.0 if left <= 7 else (0.7 if left <= 30 else (0.2 if left <= 60 else 0.0))
        frag_n = 1.0 if b["fragile"] else 0.0
        ops_n = ops_map.get(b["batch_no"], 0) / max_ops
        score = round(((rw_val * val_n + rw_freq * freq_n + rw_err * err_n + rw_exp * exp_n + rw_frag * frag_n + rw_ops * ops_n) / w_sum) * 100, 1)
        reasons = []
        if b["q_status"] != "ok":
            score = min(100.0, round(score + 20, 1))
            reasons.append(f"Trạng thái {b['q_status']}")
        if left <= 30:
            reasons.append(f"Hết/cận hạn ({left} ngày)")
        if adj_map.get(b["batch_no"], 0):
            reasons.append(f"Từng điều chỉnh {adj_map[b['batch_no']]} lần")
        if val_n >= 0.6:
            reasons.append("Giá trị tồn cao")
        if b["fragile"]:
            reasons.append("Hàng dễ vỡ/móp")
        if not reasons:
            reasons.append("Kiểm kê định kỳ ABC")
        if score < min_risk:
            continue
        out.append({
            "batch_id": b["id"], "sku": b["sku"], "name": b["name"], "batch_no": b["batch_no"],
            "zone": b["zone"], "bin": b["bin"], "loc": f"{b['zone']}-{b['bin']:02d}",
            "qty": b["qty"], "value": val, "left_days": left, "q_status": b["q_status"],
            "locked": bool(b["locked"]), "abc": abc_map.get(b["product_id"], "C"),
            "risk_score": score, "reasons": "; ".join(reasons),
        })
    out.sort(key=lambda x: -x["risk_score"])
    return out


def rca_candidates(con, batch_row, variance, val_diff):
    """Sinh danh sách giả thuyết nguyên nhân gốc rễ (RCA) để Nhóm 2 đối chiếu hiện trường và tự chọn kết luận."""
    if variance == 0:
        return ["Khớp tồn kho hệ thống"], "Tự động ghi nhận", True
    hints = []
    dups = con.execute("SELECT COUNT(*) FROM txs WHERE batch_no=? AND ABS(qty)=?", (batch_row["batch_no"], abs(variance))).fetchone()[0]
    if dups:
        hints.append("Nghi nhập/xuất trùng giao dịch khớp đúng số lượng chênh lệch")
    if abs(variance) % 12 == 0 or abs(variance) % 24 == 0:
        hints.append("Nghi nhầm đơn vị quy đổi (thùng / lốc / hộp)")
    adjs = con.execute("SELECT COUNT(*) FROM txs WHERE batch_no=? AND kind='ADJ'", (batch_row["batch_no"],)).fetchone()[0]
    if adjs:
        hints.append("Lô từng có điều chỉnh tồn trước đó — cần kiểm tra lại chứng từ")
    left = (date.fromisoformat(batch_row["exp"]) - today()).days
    if left < 0 or batch_row["q_status"] != "ok":
        hints.append("Hàng hết hạn/cách ly chưa ghi nhận hủy hoặc xuất tách")
    if variance < 0 and batch_row["fragile"]:
        hints.append("Hàng dễ vỡ/móp — hư hỏng trong thao tác chưa lập biên bản")
    in_tr = con.execute("SELECT COUNT(*) FROM transfers WHERE batch_id=? AND status='in_transit'", (batch_row["id"],)).fetchone()[0]
    if in_tr:
        hints.append("Có lệnh điều chuyển đang vận chuyển chưa xác nhận nhập đích")
    hints.append("Nhặt nhầm lô cùng SKU hoặc để lẫn sang ô kệ kế cận")
    hints.append("Sai lệch kiểm đếm lúc tiếp nhận / xuất kho chưa cập nhật phiếu")

    abs_val = abs(val_diff)
    tol_ok = abs(variance) <= 1 and abs_val < 500000
    if batch_row["q_status"] != "ok" or left < 0:
        lvl = "Bộ phận chất lượng (QC) + Quản lý kho"
    elif tol_ok:
        lvl = "Trong dung sai (Quản lý kho xác nhận)"
    elif abs_val < 5000000:
        lvl = "Trưởng ca / Quản lý kho"
    else:
        lvl = "Quản lý kho + Kế toán"
    return hints, lvl, tol_ok


def rca_analyze(con, batch_row, variance, val_diff):
    """Chạy luật RCA cho FMCG và xác định cấp phê duyệt theo giá trị chênh lệch."""
    hints, lvl, _ = rca_candidates(con, batch_row, variance, val_diff)
    return "; ".join(hints[:3]), lvl


# ---------- CV4: Gợi ý lộ trình lấy hàng (S-shape, nặng trước dễ vỡ sau, lạnh lấy cuối) ----------
def picking_route_suggest(con):
    """Đề xuất lộ trình lấy hàng cho các đơn mới/đã soạn: tách chặng theo khu, hàng lạnh lấy cuối."""
    zone_order = {"DRY": 1, "COS": 2, "CHL": 3, "FRZ": 4}
    zs = {z["code"]: z for z in rows(con, "SELECT * FROM zones")}
    stops = []
    # Lấy các lô đã chọn của đơn picked và lô FEFO dự kiến của đơn new
    for r in rows(con, """SELECT s.so_no, s.customer, s.status, p.sku, p.name, p.weight_kg, p.fragile,
                                 k.qty, b.batch_no, b.zone, b.bin, b.exp
                          FROM sos s JOIN picks k ON k.so_id=s.id
                          JOIN batches b ON b.id=k.batch_id JOIN products p ON p.id=s.product_id
                          WHERE s.status='picked' AND k.released=0"""):
        rack_ch, bay, lvl = bin_coords(r["bin"], zs[r["zone"]])
        stops.append({
            "so_no": r["so_no"], "customer": r["customer"], "sku": r["sku"], "name": r["name"],
            "batch_no": r["batch_no"], "qty": r["qty"], "zone": r["zone"], "bin": r["bin"],
            "loc": f"{r['zone']}-{r['bin']:02d}", "spot": f"Dãy {rack_ch} · Ô {bay} · Tầng {lvl}",
            "phase": "Chặng lạnh (lấy cuối)" if r["zone"] in ("CHL", "FRZ") else "Chặng khô (lấy trước)",
            "_ord": (zone_order.get(r["zone"], 9), 1 if r["fragile"] else 0, -r["weight_kg"], ord(rack_ch), bay if (ord(rack_ch) % 2 == 1) else -bay),
        })
    stops.sort(key=lambda x: x["_ord"])
    for idx, s in enumerate(stops, 1):
        s["step"] = idx
        del s["_ord"]
    return stops


# ---------- CV5: Hàng chậm luân chuyển (SLOB), FSN, ABC-XYZ, Expiry Risk & Tồn dư thừa ----------
def slob_analysis(con, params=None):
    """Phân tích FSN, ABC-XYZ, DIO, nguy cơ hết hạn trước khi bán hết và gợi ý phương án để Nhóm 2 ra quyết định xử lý."""
    cfg = params if isinstance(params, dict) else {}
    fast_dio = _clamp_int(cfg.get("fast_dio"), 14, 3, 60)
    slow_dio = _clamp_int(cfg.get("slow_dio"), 45, max(fast_dio + 5, 10), 180)
    cov_dry = _clamp_int(cfg.get("cov_dry"), 21, 5, 90)
    cov_cold = _clamp_int(cfg.get("cov_cold"), 10, 2, 45)
    promo_rec = _clamp_float(cfg.get("promo_rec_pct"), 70.0, 10.0, 98.0) / 100.0
    exp_buf = _clamp_int(cfg.get("exp_buf_days"), 3, 0, 30)

    rep = {x["product_id"]: x for x in demand_and_replenishment(con, cfg)}
    vabc = value_abc(con)   # ABC-XYZ: A/B/C theo giá trị (danh mục), X/Y/Z theo độ biến động nhu cầu
    bs = rows(con, """SELECT b.*, p.sku, p.name, p.price, p.storage, p.unit, COALESCE(p.shelf, 180) AS shelf_days
                      FROM batches b JOIN products p ON p.id=b.product_id
                      WHERE b.qty>0 ORDER BY b.product_id, b.exp""")
    by_sku = defaultdict(list)
    for b in bs:
        by_sku[b["product_id"]].append(b)

    sku_rows, expiry_risks = [], []
    for pid, r in rep.items():
        d_day = max(0.5, r["forecast_day"])
        av = r["av"]
        dio = round(av / d_day, 1) if d_day > 0 else 999.0
        turnover = round(365.0 / dio, 1) if dio > 0 else 0.0
        fsn = "Fast (Nhanh)" if dio <= fast_dio else ("Slow (Chậm)" if dio <= slow_dio else "Non-moving (Đứng)")
        xyz = "X" if r["cv2"] < 0.25 else ("Y" if r["cv2"] < 0.65 else "Z")
        abc_xyz = f"{vabc.get(pid, r['abc'])}{xyz}"

        cov_days = cov_cold if r["storage"] in ("chilled", "frozen") else cov_dry
        target = int(round(d_day * cov_days + r["safety"]))
        excess = max(0, av - target)
        p_row = con.execute("SELECT price, safety, lead_days, fefo, COALESCE(shelf, 180) AS shelf_days FROM products WHERE id=?", (pid,)).fetchone()
        price = p_row["price"] if p_row else 0
        excess_val = excess * price

        # Phân tích Expiry Risk theo thứ tự FEFO từng lô
        cum = 0
        high_exp_risk = False
        for b in by_sku.get(pid, []):
            left = (date.fromisoformat(b["exp"]) - today()).days
            if b["q_status"] == "ok":
                cum += max(0, b["qty"] - b["reserved"])
            sellout_days = round(max(b["qty"], cum) / d_day, 1)
            at_risk = left < 0 or sellout_days > max(0, left - exp_buf)
            if at_risk:
                high_exp_risk = True
                lot_val = b["qty"] * price
                net_promo = int(lot_val * promo_rec) if left >= 0 else 0
                expiry_risks.append({
                    "batch_id": b["id"], "product_id": pid, "sku": b["sku"], "name": b["name"],
                    "batch_no": b["batch_no"], "zone": b["zone"], "bin": b["bin"],
                    "loc": f"{b['zone']}-{b['bin']:02d}" if b["zone"] and b["bin"] else "Chờ xếp kệ",
                    "qty": b["qty"], "reserved": b["reserved"], "av_qty": max(0, b["qty"] - b["reserved"]),
                    "q_status": b["q_status"], "exp": b["exp"], "price": price,
                    "left_days": left, "sellout_days": sellout_days,
                    "shelf_pct": shelf_pct(b["exp"], b["shelf_days"]),
                    "lot_val": lot_val, "net_promo": net_promo,
                    "action": "Đề nghị hủy lô (Mẫu 03-HH) & Cách ly QC" if left < 0 else "Ưu tiên đẩy kênh tạp hóa / khuyến mãi xả FEFO",
                })

        is_slob = fsn != "Fast (Nhanh)" or excess > 0 or high_exp_risk
        if excess > 0:
            opt = f"Đề xuất xả {excess} thùng dư & rà soát hạ tồn an toàn (thu hồi dự kiến ~{int(excess_val * promo_rec):,} đ)"
        elif high_exp_risk:
            opt = "Ưu tiên xuất FEFO kênh tạp hóa (chuẩn HSD 40%) hoặc dời kệ mặt trước"
        elif fsn != "Fast (Nhanh)":
            opt = "Chậm luân chuyển — xem xét hạ định mức tồn an toàn (SS)"
        else:
            opt = "Luân chuyển tốt — giữ định mức hiện tại"

        sku_rows.append({
            "product_id": pid, "sku": r["sku"], "name": r["name"], "storage": r["storage"],
            "av": av, "forecast_day": d_day, "dio": dio, "turnover": turnover,
            "fsn": fsn, "abc_xyz": abc_xyz, "target": target,
            "base_safety": p_row["safety"] if p_row else r["safety"],
            "lead_days": p_row["lead_days"] if p_row else 2,
            "fefo_days": p_row["fefo"] if p_row and p_row["fefo"] is not None else 45,
            "excess": excess, "excess_val": excess_val,
            "is_slob": is_slob, "recommendation": opt,
        })

    sku_rows.sort(key=lambda x: (-x["excess_val"], -x["dio"]))
    expiry_risks.sort(key=lambda x: x["left_days"])
    return {
        "skus": sku_rows, "expiry_risks": expiry_risks,
        "applied_params": {
            "fast_dio": fast_dio, "slow_dio": slow_dio, "cov_dry": cov_dry,
            "cov_cold": cov_cold, "promo_rec_pct": round(promo_rec * 100, 1), "exp_buf_days": exp_buf,
        },
    }
