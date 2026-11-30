// Feature: Nhóm 3 — Soạn hàng & Đóng gói (Picking & Packing CV1–CV5)
// Hợp nhất chuẩn backend Khôi (pack_materials, pick_lists, picking_issues, /api/picking/*, /api/packing/*)
// với giao diện nâng cao: 5 giai đoạn trực quan, âm thanh quét Web Audio, khóa đỏ Scan-to-Verify, in 2 trang nhiệt A6 mã vạch SVG & đếm ngược Cut-off.
import { api, can, loc, table, form, kpi, hbar, openModal, closeModal, dmy, dmyt, num, esc, STORE, toast, today, me } from "../core.js";
import { openScanModal } from "./vision.js";

let data = null;
let tab = "cv1"; // cv1 | cv2 | cv3 | cv5
let pickMode = "batch"; // single | batch | zone
let selectedSoIds = new Set();
let activePlId = null;
let activePackSoId = null;
let packLockReason = ""; // Khóa màn hình bàn đóng gói khi quét sai SKU hoặc quét dư SL
let scanFlash = ""; // "ok" | "err"

const PRIO_META = {
  express: ["Hỏa tốc", "bad", 0],
  same_day: ["Giao trong ngày", "warn", 1],
  standard: ["Tiêu chuẩn", "info", 2],
};
const CH_META = {
  sieuthi: "Siêu thị (≥65% HSD)",
  daily: "Đại lý / HORECA (≥50% HSD)",
  taphoa: "Tạp hóa (≥40% HSD)",
};
const PACK_STAGE_META = {
  waiting_pick: ["Chờ soạn hàng", "warn"],
  picking: ["Đang lấy hàng", "info"],
  waiting_pack: ["Chờ đóng gói", "warn"],
  packing: ["Đang đóng gói", "info"],
  packed: ["Đã đóng gói", "ok"],
  issue: ["Báo lỗi / Hold", "bad"],
};

// Âm thanh phản hồi máy quét mã vạch bằng Web Audio API (không cần file âm thanh ngoài)
function playBeep(ok = true) {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ctx = new AC();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    if (ok) {
      osc.type = "sine";
      osc.frequency.setValueAtTime(1180, ctx.currentTime);
      osc.frequency.setValueAtTime(1560, ctx.currentTime + 0.06);
      gain.gain.setValueAtTime(0.12, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.16);
      osc.start();
      osc.stop(ctx.currentTime + 0.16);
    } else {
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(220, ctx.currentTime);
      osc.frequency.setValueAtTime(160, ctx.currentTime + 0.14);
      gain.gain.setValueAtTime(0.18, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.34);
      osc.start();
      osc.stop(ctx.currentTime + 0.34);
    }
  } catch { /* bỏ qua nếu trình duyệt chặn audio */ }
}

// Vẽ mã vạch SVG chuẩn Code128 minh họa sắc nét cho nhãn nhiệt A6
function svgBarcode(code, height = 48) {
  const s = String(code || "STOCKOPS");
  let bits = "11010010000";
  for (let i = 0; i < s.length; i++) {
    const v = s.charCodeAt(i);
    bits += ((v * 7 + i * 13) % 2 ? "1101" : "1011") + ((v >> 1) % 2 ? "00110" : "01001") + "10";
  }
  bits += "1100011101011";
  const w = bits.length * 2;
  let rects = "";
  for (let i = 0; i < bits.length; i++) {
    if (bits[i] === "1") rects += `<rect x="${i * 2}" y="0" width="2" height="${height}" fill="#111"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${height}" width="100%" height="${height}" preserveAspectRatio="none">${rects}</svg>`;
}

// Tính thời gian còn lại tới mốc Cut-off (12:00 / 16:00 / 20:00)
function cutoffCountdown(slot) {
  const [hh, mm] = String(slot || "16:00").split(":").map(Number);
  const now = new Date();
  const target = new Date(now);
  target.setHours(hh || 16, mm || 0, 0, 0);
  const diffMin = Math.round((target - now) / 60000);
  if (diffMin <= 0) return { label: "Đã qua mốc Cut-off", cls: "bad", mins: diffMin };
  const h = Math.floor(diffMin / 60), m = diffMin % 60;
  return {
    label: `Còn ${h ? `${h}g ` : ""}${m}p`,
    cls: diffMin <= 60 ? "bad" : (diffMin <= 150 ? "warn" : "ok"),
    mins: diffMin,
  };
}

// Gợi ý vật tư đóng gói phù hợp từ bảng pack_materials theo hàng lạnh / dễ vỡ / trọng lượng
function suggestMaterial(o, mats) {
  if (!mats?.length) return "";
  const kg = (Number(o.weight_kg) || 4) * (Number(o.qty) || 1);
  if (o.storage === "chilled" || o.storage === "frozen") {
    const ice = mats.find((m) => m.for_cold && m.stock > 0);
    if (ice) return ice.code;
  }
  if (o.fragile) {
    const frag = mats.find((m) => m.for_fragile && !m.for_cold && m.max_kg >= kg && m.stock > 0)
      || mats.find((m) => m.for_fragile && m.stock > 0);
    if (frag) return frag.code;
  }
  const fit = mats.find((m) => !m.for_cold && m.max_kg >= kg && m.stock > 0) || mats.find((m) => m.stock > 0) || mats[0];
  return fit ? fit.code : "";
}

// ---------- Điều khiển giao diện & tương tác ----------
function pkTab(t) { tab = t; window.route(); }
function pkSetMode(m) { pickMode = m; window.route(); }
function pkSelectPl(id) { activePlId = id; tab = "cv2"; window.route(); }
function pkSelectPack(id) { activePackSoId = id; packLockReason = ""; tab = "cv3"; window.route(); }
function pkUnlockPack() { packLockReason = ""; playBeep(true); window.route(); }

function pkToggleSo(id) {
  if (selectedSoIds.has(id)) selectedSoIds.delete(id);
  else selectedSoIds.add(id);
  window.route();
}

function pkSelectAllNew(onlyExpress = false) {
  const news = (data?.orders || []).filter((o) => o.status === "new");
  const list = onlyExpress ? news.filter((o) => o.priority === "express") : news;
  if (list.length && list.every((o) => selectedSoIds.has(o.id))) {
    list.forEach((o) => selectedSoIds.delete(o.id));
  } else {
    selectedSoIds = new Set(list.map((o) => o.id));
  }
  window.route();
}

// Modal tạo đơn bán mới (hỗ trợ cả mức ưu tiên & mốc Cut-off)
async function pkNewOrder() {
  const prods = await api("/products");
  const custs = data?.customers || [];
  form("Tạo đơn bán hàng (SO)", [
    { k: "customer", label: "Khách hàng", opts: custs.length ? custs.map((c) => [c.name, `${c.name} (${c.route_zone})`]) : [["Siêu thị An Phú", "Siêu thị An Phú"]] },
    { k: "product_id", label: "Sản phẩm", opts: prods.map((p) => [p.id, `${p.sku} · ${p.name} (tồn ${num(p.stock)})`]) },
    { k: "qty", label: "Số lượng (thùng)", type: "number", val: 5 },
    { k: "priority", label: "Độ ưu tiên soạn hàng", opts: [["standard", "Tiêu chuẩn"], ["same_day", "Giao trong ngày"], ["express", "Hỏa tốc (Ưu tiên #1)"]] },
    { k: "cutoff_slot", label: "Mốc Cut-off bàn giao vận chuyển", opts: [["12:00", "Chuyến trưa 12:00"], ["16:00", "Chuyến chiều 16:00"], ["20:00", "Chuyến tối 20:00"]] },
    { k: "due", label: "Hạn giao hàng", type: "date", val: today() },
  ], (v) => api("/orders", "POST", v), "Tạo đơn bán");
}

// CV1: Tạo Pick List (Single / Batch / Zone)
async function pkCreateList() {
  const ids = [...selectedSoIds].filter((id) => (data?.orders || []).some((o) => o.id === id && o.status === "new"));
  if (!ids.length) return toast("Hãy tích chọn ít nhất 1 đơn ở hàng chờ để tạo Pick List", false);
  const assignee = document.getElementById("pkAssignee")?.value || me?.name || "Picker";
  const zoneFilter = document.getElementById("pkZoneFilter")?.value || "";
  if (pickMode === "single" && ids.length > 1) {
    return toast("Chế độ Lấy đơn lẻ (Single) chỉ chọn 1 đơn mỗi Pick List — chuyển sang Batch/Zone để gom nhiều đơn", false);
  }
  try {
    const res = await api("/picking/lists", "POST", {
      so_ids: ids, method: pickMode, assignee, zone_filter: zoneFilter,
    });
    selectedSoIds.clear();
    activePlId = res.pick_list_id;
    tab = "cv2";
    playBeep(true);
    toast(`Đã phát hành lệnh ${res.pick_no} (${ids.length} đơn) giao ${assignee}`);
    window.route();
  } catch (e) {
    playBeep(false);
    toast(e.message, false);
  }
}

// CV2: Quét xác nhận tại kệ (Bin Barcode + SKU Barcode + SL thực lấy)
async function pkScanStop(plId, pickId, override = null) {
  const binEl = document.getElementById("pkScanBin");
  const skuEl = document.getElementById("pkScanSku");
  const qtyEl = document.getElementById("pkScanQty");
  const bin_code = override?.bin_code ?? (binEl?.value || "").trim();
  const sku_code = override?.sku_code ?? (skuEl?.value || "").trim();
  const qty = override?.qty ?? (parseInt(qtyEl?.value || "0", 10) || 0);
  try {
    const res = await api(`/picking/lists/${plId}/scan-stop`, "POST", { pick_id: pickId, bin_code, sku_code, qty });
    playBeep(true);
    scanFlash = "ok";
    if (res.pl_done) {
      toast("✓ Hoàn tất toàn bộ Pick List! Hàng đã tự động chuyển sang Bàn đóng gói (CV3).");
      tab = "cv3";
    } else if (res.so_done) {
      toast("✓ Đã lấy đủ 100% đơn — tiếp tục chặng kế tiếp trên lộ trình S-Shape!");
    } else {
      toast(`✓ Quét xác nhận +${qty} thùng hợp lệ`);
    }
    window.route();
  } catch (e) {
    playBeep(false);
    scanFlash = "err";
    const card = document.getElementById("pkGuidedCard");
    if (card) {
      card.classList.remove("pk-shake");
      void card.offsetWidth;
      card.classList.add("pk-shake");
    }
    toast(e.message, false);
  }
}

// Điền nhanh đúng mã kệ & SKU để kiểm thử thao tác
function pkFillCorrectStop(locCode, skuCode, remQty) {
  const b = document.getElementById("pkScanBin");
  const s = document.getElementById("pkScanSku");
  const q = document.getElementById("pkScanQty");
  if (b) b.value = locCode;
  if (s) s.value = skuCode;
  if (q) q.value = remQty;
  toast(`Đã nạp mã chuẩn ${locCode} · ${skuCode}`);
}

// Dùng Camera CV nhận diện SKU ngay tại kệ hoặc bàn đóng gói
function pkCameraScan(targetInputId) {
  openScanModal((res) => {
    const code = res?.product?.sku || res?.extracted?.sku || res?.extracted?.barcode;
    if (!code) return toast("Không nhận diện được mã SKU từ ảnh", false);
    const el = document.getElementById(targetInputId);
    if (el) el.value = code;
    playBeep(true);
    toast(`Camera CV nhận diện: ${code}`);
  });
}

// CV2: Modal Báo sự cố tại kệ (hết hàng / hỏng / sai vị trí -> tự điều hướng kệ dự phòng + mở kiểm kê Nhóm 2)
function pkOpenIssueModal(plId, stop) {
  form(`Báo sự cố tại kệ ${stop.loc} — ${stop.so_no} (${stop.sku})`, [
    { k: "reason", label: "Loại sự cố phát hiện tại hiện trường", opts: [
      ["Hết hàng thực tế tại kệ (lệch tồn hệ thống)", "Hết hàng thực tế tại kệ (lệch tồn hệ thống)"],
      ["Hàng móp vỡ / rách bao bì / ẩm ướt không đạt xuất", "Hàng móp vỡ / rách bao bì / ẩm ướt không đạt xuất"],
      ["Sai vị trí / không tìm thấy lô đúng FEFO tại ô kệ", "Sai vị trí / không tìm thấy lô đúng FEFO tại ô kệ"],
    ] },
    { k: "actual_qty", label: `Số lượng thực tế lấy được tại kệ (cần ${stop.qty}, nhập < ${stop.qty})`, type: "number", val: 0 },
  ], async (v) => {
    const res = await api(`/picking/lists/${plId}/report-issue`, "POST", {
      pick_id: stop.pick_id, reason: v.reason, actual_qty: Number(v.actual_qty) || 0,
    });
    playBeep(true);
    toast(res.message + (res.count_id ? ` · Đã tự mở phiếu Kiểm kê #${res.count_id} cho Nhóm 2` : ""));
  }, "Gửi báo cáo & Điều hướng kệ dự phòng");
}

// CV3: Scan-to-Verify từng món tại Bàn đóng gói (tự khóa đỏ + còi báo động khi sai SKU hoặc dư SL)
async function pkVerifyScan(soId, override = null) {
  if (packLockReason && !override?.bypassLock) {
    playBeep(false);
    return toast("Bàn đóng gói đang bị KHÓA ĐỎ — hãy kiểm tra hàng thực tế và bấm Mở khóa trước!", false);
  }
  const sku_code = override?.sku_code ?? (document.getElementById("pkPackSku")?.value || "").trim();
  const qty = override?.qty ?? (parseInt(document.getElementById("pkPackQty")?.value || "1", 10) || 1);
  try {
    const res = await api(`/packing/orders/${soId}/verify`, "POST", { sku_code, qty });
    packLockReason = "";
    playBeep(true);
    toast(res.done
      ? `✓ Đủ 100% (${res.verified}/${res.total} thùng) — Đã mở khóa chọn vật tư, cân nặng & in nhãn A6!`
      : `✓ Đã quét xác thực ${res.verified}/${res.total} thùng`);
    window.route();
  } catch (e) {
    playBeep(false);
    packLockReason = e.message || "Phát hiện quét sai sản phẩm hoặc vượt số lượng đơn hàng!";
    toast(packLockReason, false);
    window.route();
  }
}

// CV3: Packer báo lỗi ngoại quan QC -> trả Picker đổi hàng mới
function pkPackQcFail(soId, soNo) {
  form(`Báo lỗi QC ngoại quan tại bàn đóng gói — ${soNo}`, [
    { k: "note", label: "Mô tả lỗi ngoại quan để Picker đi đổi hàng", val: "Thùng bị móp rách / dính ẩm khi kiểm ngoại quan tại bàn đóng gói" },
  ], async (v) => {
    await api(`/packing/orders/${soId}/verify`, "POST", { qc_fail: true, note: v.note });
    playBeep(false);
    toast(`Đã chuyển ${soNo} sang Báo lỗi QC & thông báo Picker đổi hàng`, false);
  }, "Xác nhận Báo lỗi QC");
}

// CV4: Giả lập cân điện tử tự tính trọng lượng kiện hàng (khối lượng hàng + bì thùng)
function pkWeighScale(soId) {
  const o = (data?.orders || []).find((x) => x.id === soId);
  if (!o) return;
  const tare = (o.storage === "chilled" || o.storage === "frozen") ? 1.2 : 0.6;
  const gross = Math.max(0.5, Number((((Number(o.weight_kg) || 3.5) * (Number(o.qty) || 1)) + tare).toFixed(2)));
  const el = document.getElementById("pkWeight");
  if (el) el.value = gross;
  playBeep(true);
  toast(`Cân điện tử ghi nhận: ${gross} kg (gồm bao bì ${tare} kg)`);
}

// CV4: Sinh nhanh mã vận đơn & điền sẵn vào ô xác nhận quét
function pkGenTracking(soNo) {
  const trk = `VD-${String(soNo || "SO").replace(/[^A-Z0-9]/gi, "")}-${today().replace(/-/g, "").slice(4)}`;
  const el = document.getElementById("pkTracking");
  if (el) el.value = trk;
  playBeep(true);
  toast(`Đã sinh & quét mã vận đơn ${trk}`);
}

// CV4: Hoàn tất đóng gói (trừ tồn vật tư, lưu cân nặng & vận đơn -> chuyển sang Chờ xuất kho Nhóm 4)
async function pkCompletePack(soId) {
  const material_code = document.getElementById("pkMatCode")?.value || "";
  const weight_kg = parseFloat(document.getElementById("pkWeight")?.value || "0") || 0;
  const tracking_code = (document.getElementById("pkTracking")?.value || "").trim();
  try {
    const res = await api(`/packing/orders/${soId}/complete`, "POST", { material_code, weight_kg, tracking_code });
    playBeep(true);
    toast(`✓ Hoàn tất đóng gói! Mã vận đơn ${res.tracking_code} đã chuyển sang Nhóm 4 (Xuất kho).`);
    activePackSoId = null;
    window.route();
  } catch (e) {
    playBeep(false);
    toast(e.message, false);
  }
}

// CV4: In bộ 2 trang nhiệt A6 (Trang 1: Phiếu đóng gói Packing Slip | Trang 2: Nhãn vận chuyển Shipping Label + SVG Barcode + Icon cảnh báo)
function pkPrintA6(soId) {
  const o = (data?.orders || []).find((x) => x.id === soId);
  if (!o) return;
  const trk = document.getElementById("pkTracking")?.value?.trim() || o.tracking_code || `VD-${String(o.so_no).replace(/[^A-Z0-9]/gi, "")}-${today().replace(/-/g, "").slice(4)}`;
  const wKg = document.getElementById("pkWeight")?.value || o.pack_weight_kg || (((Number(o.weight_kg) || 3.5) * o.qty) + 0.6).toFixed(1);
  const matCode = document.getElementById("pkMatCode")?.value || o.pack_material || suggestMaterial(o, data?.pack_materials);
  const mat = (data?.pack_materials || []).find((m) => m.code === matCode);

  const warns = [];
  if (o.fragile) warns.push("🍷 HÀNG DỄ VỠ — XẾP NHẸ TAY");
  if (o.storage === "frozen") warns.push("❄️ ĐÔNG LẠNH ≤ -18°C");
  else if (o.storage === "chilled") warns.push("❄️ HÀNG MÁT 2–8°C");
  warns.push("⬆️ ĐỂ THẲNG ĐỨNG");

  const picksHtml = (o.picks || []).map((k, i) => `<tr>
    <td style="text-align:center">${i + 1}</td>
    <td><b>${esc(o.sku)}</b><br><small>${esc(o.name)}</small></td>
    <td style="text-align:center"><b>${esc(k.batch_no)}</b><br><small>HSD ${dmy(k.exp)}</small></td>
    <td style="text-align:center"><b>${num(k.qty)}</b> ${esc(o.unit || "thùng")}</td>
  </tr>`).join("");

  const w = window.open("", "_blank", "width=520,height=760");
  if (!w) return toast("Trình duyệt đang chặn popup in nhãn A6 — hãy cho phép popup", false);
  w.document.write(`<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><title>Nhãn nhiệt A6 · ${esc(o.so_no)}</title>
    <style>
      @page { size: 105mm 148mm; margin: 4mm; }
      body { font-family: "Segoe UI", Arial, sans-serif; margin: 0; padding: 12px; color: #111; background: #f3f4f6; }
      .a6 { width: 100mm; min-height: 140mm; margin: 0 auto 14px; background: #fff; border: 2px solid #111; padding: 8px; box-sizing: border-box; page-break-after: always; display: flex; flex-direction: column; justify-content: space-between; }
      .a6:last-child { page-break-after: auto; }
      .hd { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #111; padding-bottom: 5px; margin-bottom: 6px; }
      .hd b { font-size: 14px; }
      .box { border: 1.5px solid #111; padding: 5px 7px; margin-bottom: 6px; font-size: 11px; line-height: 1.4; }
      table { width: 100%; border-collapse: collapse; font-size: 10.5px; margin: 4px 0; }
      th, td { border: 1px solid #333; padding: 4px; }
      th { background: #eee; }
      .warn-row { display: flex; flex-wrap: wrap; gap: 4px; margin: 6px 0; }
      .wtag { border: 1.5px solid #111; padding: 3px 6px; font-weight: 700; font-size: 10.5px; border-radius: 3px; }
      .bc { text-align: center; padding: 6px 4px; border-top: 1.5px dashed #111; margin-top: 6px; }
      .bc-code { font-family: monospace; font-size: 13px; font-weight: 700; letter-spacing: 1.5px; margin-top: 3px; }
      .route-big { font-size: 24px; font-weight: 900; border: 2px solid #111; padding: 2px 10px; }
      @media print { body { background: #fff; padding: 0; } .noprint { display: none; } }
    </style></head><body>
    <div class="noprint" style="text-align:center;margin-bottom:10px">
      <button onclick="window.print()" style="padding:8px 18px;font-weight:700;cursor:pointer;background:#123a7a;color:#fff;border:0;border-radius:6px">🖨 In bộ 2 nhãn nhiệt A6 (Packing Slip + Shipping Label)</button>
    </div>

    <!-- TRANG 1: PHIẾU ĐÓNG GÓI (PACKING SLIP) -->
    <div class="a6">
      <div>
        <div class="hd"><div><b>STOCKOPS WMS</b><br><small>PHIẾU ĐÓNG GÓI (PACKING SLIP)</small></div>
          <div style="text-align:right"><b>${esc(o.so_no)}</b><br><small>${dmy(today())}</small></div></div>
        <div class="box">
          <b>Người nhận:</b> ${esc(o.customer)}<br>
          <b>Kênh / Tuyến:</b> ${esc(CH_META[o.channel] || o.channel)} · Tuyến <b>${esc(o.route_zone || "Q1")}</b><br>
          <b>Cut-off:</b> ${esc(o.cutoff_slot || "16:00")} · <b>Khay:</b> ${esc(o.tote_code || "-")}
        </div>
        <table>
          <thead><tr><th style="width:24px">#</th><th>SKU / Tên hàng</th><th>Số lô FEFO</th><th style="width:54px">SL</th></tr></thead>
          <tbody>${picksHtml || `<tr><td colspan="4" style="text-align:center">${esc(o.sku)} × ${num(o.qty)}</td></tr>`}</tbody>
        </table>
        <div class="box" style="margin-top:6px">
          <b>Vật tư đóng gói:</b> ${esc(mat ? `${mat.code} — ${mat.name} (${mat.dims})` : (matCode || "Thùng tiêu chuẩn"))}<br>
          <b>Trọng lượng tổng:</b> <b>${esc(wKg)} kg</b> · <b>Trạng thái QC:</b> Đạt 100% Scan-to-Verify
        </div>
      </div>
      <div class="bc">
        ${svgBarcode(o.so_no, 36)}
        <div class="bc-code">${esc(o.so_no)} · PACKER: ${esc(me?.name || "Nhóm 3")}</div>
      </div>
    </div>

    <!-- TRANG 2: NHÃN VẬN CHUYỂN (SHIPPING LABEL) -->
    <div class="a6">
      <div>
        <div class="hd">
          <div><b>STOCKOPS EXPRESS</b><br><small>NHÃN VẬN CHUYỂN (SHIPPING LABEL)</small></div>
          <div class="route-big">${esc(o.route_zone || "Q1")}</div>
        </div>
        <div class="bc" style="border-top:0;border-bottom:1.5px solid #111;margin-top:0;padding-top:2px">
          ${svgBarcode(trk, 50)}
          <div class="bc-code">${esc(trk)}</div>
        </div>
        <div class="box" style="margin-top:6px">
          <b>TỪ:</b> Kho Tổng StockOps — KCN Sóng Thần 1, Bình Dương<br>
          <b>ĐẾN:</b> <span style="font-size:13px"><b>${esc(o.customer)}</b></span><br>
          ${o.customer_address ? `<b>Đ/C:</b> ${esc(o.customer_address)}<br>` : ""}
          ${o.customer_phone ? `<b>SĐT:</b> ${esc(o.customer_phone)}<br>` : ""}
          <b>Đơn hàng:</b> ${esc(o.so_no)} · <b>Hạn giao:</b> ${dmy(o.due)} · <b>Cut-off:</b> ${esc(o.cutoff_slot || "16:00")}
        </div>
        <div class="box" style="display:flex;justify-content:space-between">
          <div><b>SKU:</b> ${esc(o.sku)}<br><b>Số lượng:</b> ${num(o.qty)} ${esc(o.unit || "thùng")}</div>
          <div style="text-align:right"><b>Khối lượng:</b> ${esc(wKg)} kg<br><b>Ưu tiên:</b> ${(PRIO_META[o.priority] || PRIO_META.standard)[0]}</div>
        </div>
        <div class="warn-row">${warns.map((x) => `<span class="wtag">${x}</span>`).join("")}</div>
      </div>
      <div style="border-top:1px dashed #333;padding-top:5px;font-size:10px;display:flex;justify-content:space-between">
        <span>Chữ ký người nhận: ____________________</span>
        <span>${esc(STORE[o.storage] || "")}</span>
      </div>
    </div>
  </body></html>`);
  w.document.close();
}

// ---------- Render chính trang Nhóm 3 ----------
async function render() {
  data = await api("/orders");
  const orders = data.orders || [];
  const pls = data.pick_lists || [];
  const pickers = data.pickers || [];
  const mats = data.pack_materials || [];
  const issues = data.issues || [];
  const sla = data.sla || { cutoffs: [], avg_cycle_min: 0, accuracy_rate: 100, staff: [] };

  const cWaitPick = orders.filter((o) => o.status === "new");
  const cPicking = orders.filter((o) => o.status === "picked" && o.pack_status === "picking");
  const cWaitPack = orders.filter((o) => o.status === "picked" && o.pack_status === "waiting_pack");
  const cPacking = orders.filter((o) => o.status === "picked" && o.pack_status === "packing");
  const cPacked = orders.filter((o) => o.pack_status === "packed" || o.status === "shipping");
  const cIssue = orders.filter((o) => o.pack_status === "issue");

  // Thanh Pipeline 5 giai đoạn trực quan bấm nhảy nhanh giữa các công đoạn
  const pipeline = `<div class="pk-pipe">
    <button type="button" class="pk-step ${tab === "cv1" ? "on" : ""}" onclick="pkTab('cv1')"><span>1. Chờ soạn hàng</span><b>${cWaitPick.length}</b><small>Lập Pick List FEFO</small></button>
    <button type="button" class="pk-step ${tab === "cv2" ? "on" : ""}" onclick="pkTab('cv2')"><span>2. Đang lấy hàng</span><b>${cPicking.length}</b><small>Quét kệ &amp; SKU (S-Shape)</small></button>
    <button type="button" class="pk-step ${tab === "cv3" ? "on" : ""}" onclick="pkTab('cv3')"><span>3. Chờ đóng gói</span><b>${cWaitPack.length}</b><small>Chuyển về Bàn đóng gói</small></button>
    <button type="button" class="pk-step ${tab === "cv3" ? "on" : ""}" onclick="pkTab('cv3')"><span>4. Đang đóng gói</span><b>${cPacking.length}</b><small>Scan-to-Verify &amp; Cân</small></button>
    <button type="button" class="pk-step ${tab === "cv5" ? "on" : ""}" onclick="pkTab('cv5')"><span>5. Đã đóng gói</span><b>${cPacked.length}</b><small>Sẵn sàng bàn giao Xuất</small></button>
    <button type="button" class="pk-step bad ${cIssue.length ? "has-err" : ""}" onclick="pkTab('cv5')"><span>⚠ Báo lỗi / QC</span><b>${cIssue.length}</b><small>Cần xử lý / đổi hàng</small></button>
  </div>`;

  const tabs = `<div class="tabs">
    <button class="${tab === "cv1" ? "on" : ""}" onclick="pkTab('cv1')">CV1: Hàng chờ &amp; Tạo Pick List (${cWaitPick.length})</button>
    <button class="${tab === "cv2" ? "on" : ""}" onclick="pkTab('cv2')">CV2: Thực thi lấy hàng tại kệ (${pls.filter((p) => p.status === "picking").length})</button>
    <button class="${tab === "cv3" ? "on" : ""}" onclick="pkTab('cv3')">CV3 &amp; CV4: Bàn đóng gói &amp; In nhãn A6 (${cWaitPack.length + cPacking.length})</button>
    <button class="${tab === "cv5" ? "on" : ""}" onclick="pkTab('cv5')">CV5: Giám sát Cut-off SLA &amp; Năng suất</button>
  </div>`;

  let bodyHtml = "";

  // ===== TAB CV1: HÀNG CHỜ ĐƠN & PHÁT HÀNH PICK LIST =====
  if (tab === "cv1") {
    const pickedValidIds = [...selectedSoIds].filter((id) => cWaitPick.some((o) => o.id === id));
    const modeCards = `<div class="pk-modes">
      <button type="button" class="pk-mode ${pickMode === "single" ? "on" : ""}" onclick="pkSetMode('single')">
        <b>1. Lấy đơn lẻ (Single Order)</b><small>Đơn Hỏa tốc, đơn lớn hoặc hàng cồng kềnh — lấy riêng từng đơn</small>
      </button>
      <button type="button" class="pk-mode ${pickMode === "batch" ? "on" : ""}" onclick="pkSetMode('batch')">
        <b>2. Lấy gom theo mẻ (Batch Picking)</b><small>Gom nhiều đơn cùng tuyến/khu đi 1 vòng S-Shape chia vào các giỏ TOTE</small>
      </button>
      <button type="button" class="pk-mode ${pickMode === "zone" ? "on" : ""}" onclick="pkSetMode('zone')">
        <b>3. Lấy theo khu vực (Zone Picking)</b><small>Chia Picker phụ trách riêng từng khu DRY / COS / CHL / FRZ</small>
      </button>
    </div>`;

    const orderRows = orders.map((o) => {
      const [plb, pcls] = PRIO_META[o.priority] || PRIO_META.standard;
      const [slb, scls] = PACK_STAGE_META[o.pack_status] || [o.pack_status, ""];
      const chk = o.status === "new" && can("so.pick")
        ? `<input type="checkbox" ${selectedSoIds.has(o.id) ? "checked" : ""} onchange="pkToggleSo(${o.id})" aria-label="Chọn ${esc(o.so_no)}">`
        : "";
      let acts = "";
      if (o.status === "new") {
        acts = `<div class="tools" style="justify-content:flex-end">
          ${can("so.pick") ? `<button class="btn sm ghost" title="Soạn nhanh FEFO bỏ qua Pick List" onclick="run(() => api('/orders/${o.id}/pick', 'POST'), 'Đã soạn nhanh FEFO — đơn chuyển sang Chờ đóng gói')">Soạn nhanh</button>` : ""}
          ${can("so.cancel") ? `<button class="btn sm ghost" onclick="run(() => api('/orders/${o.id}/cancel', 'POST'), 'Đã hủy đơn')">Hủy</button>` : ""}
        </div>`;
      } else if (o.status === "picked") {
        acts = `<div class="tools" style="justify-content:flex-end">
          ${o.pack_status === "picking" && o.pick_list_id ? `<button class="btn sm info" onclick="pkSelectPl(${o.pick_list_id})">Mở quét kệ</button>` : ""}
          ${(o.pack_status === "waiting_pack" || o.pack_status === "packing") && can("so.pack") ? `<button class="btn sm ok" onclick="pkSelectPack(${o.id})">Mở bàn đóng gói</button>` : ""}
          ${o.pack_status === "packed" ? `<button class="btn sm ghost" onclick="pkPrintA6(${o.id})">In nhãn A6</button>` : ""}
          ${can("so.pick") ? `<button class="btn sm ghost" onclick="run(() => api('/orders/${o.id}/unpick', 'POST'), 'Đã hoàn giữ tồn để soạn lại FEFO')">Soạn lại</button>` : ""}
        </div>`;
      } else {
        acts = `<button class="btn sm ghost" onclick="pkPrintA6(${o.id})">In lại A6</button>`;
      }
      return `<tr>
        <td style="width:32px">${chk}</td>
        <td><b>${esc(o.so_no)}</b> <span class="tag ${pcls}">${plb}</span>
          <small>Cut-off <b>${esc(o.cutoff_slot || "16:00")}</b> · Hạn ${dmy(o.due)}${o.tote_code ? ` · ${esc(o.tote_code)}` : ""}</small>
          ${o.audit_status === "returned" ? `<div class="callout bad" style="margin:4px 0 0;padding:4px 8px;font-size:.78rem"><b>Xuất kho trả về:</b> ${esc(o.audit_note || "Cần đổi lô đúng chuẩn % HSD")}</div>` : ""}</td>
        <td><b>${esc(o.customer)}</b><small>${esc(CH_META[o.channel] || o.channel)} · Tuyến ${esc(o.route_zone || "Q1")}</small></td>
        <td><b>${esc(o.sku)}</b> ${esc(o.name)}<small>${esc(STORE[o.storage] || o.storage)}${o.fragile ? " · 🍷 Dễ vỡ" : ""}</small></td>
        <td class="r"><b>${num(o.qty)}</b><small>${esc(o.unit || "thùng")}</small></td>
        <td><span class="tag ${scls}">${slb}</span>${o.tracking_code ? `<small>${esc(o.tracking_code)}</small>` : ""}</td>
        <td class="r">${acts}</td>
      </tr>`;
    }).join("");

    bodyHtml = `${can("so.pick") ? `<div class="card">
      <div class="head card-head">
        <div><h2>CV1: Lập Lệnh Lấy Hàng (Pick List) theo lộ trình FEFO &amp; S-Shape</h2>
          <p class="sub">Chọn phương thức, tích đơn hàng chờ và phân công nhân viên lấy hàng (Picker)</p></div>
        <div class="tools">
          <button class="btn sm ghost" onclick="pkSelectAllNew(true)">Chọn đơn Hỏa tốc</button>
          <button class="btn sm ghost" onclick="pkSelectAllNew(false)">Chọn tất cả chờ soạn (${cWaitPick.length})</button>
        </div>
      </div>
      ${modeCards}
      <div class="tools" style="margin-top:12px;flex-wrap:wrap">
        <label style="margin:0;min-width:210px">Nhân viên lấy hàng (Picker)
          <select id="pkAssignee">${(pickers.length ? pickers : [{ name: me?.name || "Nhân viên soạn" }]).map((p) => `<option value="${esc(p.name)}">${esc(p.name)}${p.username ? ` (${esc(p.username)})` : ""}</option>`).join("")}</select>
        </label>
        ${pickMode === "zone" ? `<label style="margin:0;min-width:170px">Khu vực phụ trách
          <select id="pkZoneFilter"><option value="">Tất cả khu</option><option value="DRY">Kho khô (DRY)</option><option value="COS">Mỹ phẩm (COS)</option><option value="CHL">Kho mát (CHL)</option><option value="FRZ">Kho đông (FRZ)</option></select>
        </label>` : ""}
        <button class="btn" style="margin-top:18px" ${pickedValidIds.length ? "" : "disabled"} onclick="pkCreateList()">
          Phát hành Pick List (${pickedValidIds.length} đơn · ${pickMode.toUpperCase()})
        </button>
      </div>
    </div>` : ""}
    <div class="card">
      <div class="head card-head"><h2>Danh sách Đơn bán hàng (SO) đang xử lý (${orders.length})</h2>
        <span class="sub">Tự động xếp ưu tiên: Hỏa tốc → Giao trong ngày → Tiêu chuẩn</span></div>
      ${table(["", "Đơn hàng & Cut-off", "Khách hàng & Kênh", "Sản phẩm", "SL*", "Trạng thái Nhóm 3", "Thao tác*"], orderRows)}
    </div>`;

  // ===== TAB CV2: THỰC THI LẤY HÀNG TẠI KỆ (MOBILE-FIRST GUIDED SCAN) =====
  } else if (tab === "cv2") {
    const activePl = pls.find((p) => p.id === activePlId) || pls.find((p) => p.status === "picking") || pls[0];
    const plTabs = pls.slice(0, 8).map((p) => {
      const done = (p.stops || []).filter((s) => s.picked_qty >= s.qty).length;
      const tot = (p.stops || []).length;
      return `<button type="button" class="btn sm ${activePl?.id === p.id ? "" : "ghost"}" onclick="pkSelectPl(${p.id})">
        ${esc(p.pick_no)} (${done}/${tot}) · ${esc(p.assignee)}
      </button>`;
    }).join("");

    if (!activePl) {
      bodyHtml = `<div class="card empty">Chưa có Pick List nào. Hãy sang <b>CV1: Hàng chờ &amp; Tạo Pick List</b> để phát hành lệnh lấy hàng.</div>`;
    } else {
      const stops = activePl.stops || [];
      const curStop = stops.find((s) => s.picked_qty < s.qty) || null;
      const doneCnt = stops.filter((s) => s.picked_qty >= s.qty).length;
      const pct = stops.length ? Math.round((doneCnt / stops.length) * 100) : 100;

      const guidedCard = curStop ? `<div id="pkGuidedCard" class="card pk-guide ${scanFlash === "err" ? "pk-shake" : ""}">
        <div class="head card-head">
          <div>
            <span class="tag info">CHẶNG ${curStop.step}/${stops.length} · ${esc(curStop.phase)}</span>
            <h2 style="margin-top:6px">Tới kệ <span class="loc">${esc(curStop.loc)}</span> (${esc(curStop.spot)}) — Bỏ vào giỏ <b>${esc(curStop.tote_code || curStop.so_no)}</b></h2>
            <p class="sub">Mã vạch kệ: <code>${esc(curStop.bin_code)}</code> · Đơn <b>${esc(curStop.so_no)}</b> (${esc(curStop.customer)})</p>
          </div>
          <div class="tools">
            <button type="button" class="btn sm ghost" onclick="pkFillCorrectStop('${esc(curStop.loc)}','${esc(curStop.sku)}',${curStop.qty - curStop.picked_qty})">⚡ Điền mã chuẩn</button>
            ${can("vision.scan") ? `<button type="button" class="btn sm ghost" onclick="pkCameraScan('pkScanSku')">📷 Quét SKU (CV)</button>` : ""}
          </div>
        </div>
        <div class="pk-stop-meta">
          <div><small>Sản phẩm cần lấy</small><b>${esc(curStop.sku)} — ${esc(curStop.name)}</b><small>Barcode: ${esc(curStop.barcode || curStop.sku)}</small></div>
          <div><small>Lô FEFO bắt buộc</small><b>${esc(curStop.batch_no)}</b><small>HSD: ${dmy(curStop.exp)}</small></div>
          <div><small>Tiến độ chặng</small><b>${num(curStop.picked_qty)} / ${num(curStop.qty)} thùng</b><small>Còn cần lấy: ${num(curStop.qty - curStop.picked_qty)}</small></div>
        </div>
        ${can("so.pick") ? `<div class="pk-scan-grid">
          <label>Bước 1 — Quét mã vạch Kệ (Bin Barcode)
            <input id="pkScanBin" placeholder="Vd: ${esc(curStop.loc)} hoặc ${esc(curStop.bin_code)}" value="${esc(curStop.loc)}">
          </label>
          <label>Bước 2 — Quét mã vạch Sản phẩm (SKU / EAN)
            <input id="pkScanSku" placeholder="Vd: ${esc(curStop.sku)}" value="${esc(curStop.sku)}">
          </label>
          <label>Bước 3 — SL thực lấy
            <input id="pkScanQty" type="number" min="1" max="${curStop.qty - curStop.picked_qty}" value="${curStop.qty - curStop.picked_qty}">
          </label>
        </div>
        <div class="tools" style="margin-top:10px;justify-content:space-between;flex-wrap:wrap">
          <div class="tools">
            <button type="button" class="btn sm ghost" onclick="pkScanStop(${activePl.id}, ${curStop.pick_id}, {bin_code:'SAI-99', sku_code:'${esc(curStop.sku)}', qty:1})">Thử quét nhầm kệ</button>
            <button type="button" class="btn sm ghost" onclick="pkScanStop(${activePl.id}, ${curStop.pick_id}, {bin_code:'${esc(curStop.loc)}', sku_code:'SKU-SAI-999', qty:1})">Thử quét nhầm SKU</button>
            <button type="button" class="btn sm red" onclick='pkOpenIssueModal(${activePl.id}, ${JSON.stringify(curStop).replaceAll("'", "&#39;")})'>⚠ Báo sự cố tại kệ</button>
          </div>
          <button type="button" class="btn ok" onclick="pkScanStop(${activePl.id}, ${curStop.pick_id})">✓ Xác nhận quét lấy hàng (+${curStop.qty - curStop.picked_qty})</button>
        </div>` : ""}
      </div>` : `<div class="callout ok">✓ Pick List <b>${esc(activePl.pick_no)}</b> đã hoàn tất lấy 100% các chặng! Chuyển sang <b>CV3 &amp; CV4: Bàn đóng gói</b> để Scan-to-Verify &amp; in nhãn A6.</div>`;

      const stopRows = stops.map((s) => {
        const isDone = s.picked_qty >= s.qty;
        const isCur = curStop && curStop.pick_id === s.pick_id;
        return `<tr style="${isCur ? "background:#eff6ff" : ""}">
          <td><b>#${s.step}</b></td>
          <td>${loc(s.zone, s.bin)}<small>${esc(s.spot)} · ${esc(s.phase)}</small></td>
          <td><b>${esc(s.so_no)}</b><small>Giỏ ${esc(s.tote_code || "-")} · ${esc(s.customer)}</small></td>
          <td><b>${esc(s.sku)}</b> ${esc(s.name)}<small>Lô ${esc(s.batch_no)} · HSD ${dmy(s.exp)}</small></td>
          <td class="r"><b>${num(s.picked_qty)} / ${num(s.qty)}</b></td>
          <td>${isDone ? `<span class="tag ok">✓ Đã lấy</span>` : (isCur ? `<span class="tag info">▶ Đang tới kệ</span>` : `<span class="tag warn">Chờ lấy</span>`)}${s.issue_reason ? `<small style="color:var(--bad)">${esc(s.issue_reason)}</small>` : ""}</td>
        </tr>`;
      }).join("");

      bodyHtml = `<div class="card">
        <div class="head card-head">
          <div><h2>Pick List đang quản lý</h2><p class="sub">${esc(activePl.pick_no)} · Phương thức <b>${esc(activePl.method.toUpperCase())}</b> · Phụ trách <b>${esc(activePl.assignee)}</b></p></div>
          <div class="tools">${plTabs}</div>
        </div>
        ${hbar("Tiến độ lộ trình S-Shape", pct, `${doneCnt}/${stops.length} chặng (${pct}%)`, pct === 100 ? "ok" : "info")}
      </div>
      ${guidedCard}
      <div class="card">
        <h2>Lộ trình di chuyển tối ưu S-Shape (Hàng khô/nặng lấy trước → Dễ vỡ/Lạnh lấy cuối)</h2>
        ${table(["Chặng", "Vị trí kệ", "Đơn / Giỏ TOTE", "Sản phẩm & Lô FEFO", "Đã lấy*", "Trạng thái"], stopRows)}
      </div>`;
    }

  // ===== TAB CV3 & CV4: BÀN ĐÓNG GÓI 2 CỘT (SCAN-TO-VERIFY, VẬT TƯ, CÂN & NHÃN A6) =====
  } else if (tab === "cv3") {
    const packQueue = orders.filter((o) => o.status === "picked" && (o.pack_status === "waiting_pack" || o.pack_status === "packing"));
    const curSo = packQueue.find((o) => o.id === activePackSoId) || packQueue[0] || null;

    if (!curSo) {
      bodyHtml = `<div class="card empty">Hiện không có đơn nào chờ tại Bàn đóng gói. Hãy hoàn tất lấy hàng ở <b>CV2</b> hoặc bấm <b>Soạn nhanh</b> ở <b>CV1</b>.</div>`;
    } else {
      activePackSoId = curSo.id;
      const verQty = (curSo.picks || []).reduce((s, k) => s + (Number(k.verified_qty) || 0), 0);
      const remQty = Math.max(0, curSo.qty - verQty);
      const allVerified = remQty === 0;
      const recMat = curSo.pack_material || suggestMaterial(curSo, mats);
      const estKg = curSo.pack_weight_kg || Number((((Number(curSo.weight_kg) || 3.5) * curSo.qty) + (curSo.storage === "chilled" || curSo.storage === "frozen" ? 1.2 : 0.6)).toFixed(2));
      const defTrk = curSo.tracking_code || `VD-${String(curSo.so_no).replace(/[^A-Z0-9]/gi, "")}-${today().replace(/-/g, "").slice(4)}`;

      const queuePills = packQueue.map((o) => `<button type="button" class="btn sm ${o.id === curSo.id ? "" : "ghost"}" onclick="pkSelectPack(${o.id})">
        ${esc(o.so_no)} · ${esc(o.tote_code || o.sku)} (${o.pack_status === "packing" ? "Đang đóng" : "Chờ đóng"})
      </button>`).join("");

      const lockBanner = packLockReason ? `<div class="pk-lock-banner">
        <div>
          <h3>🚨 CẢNH BÁO ĐỎ — BÀN ĐÓNG GÓI ĐÃ KHÓA TẠM THỜI</h3>
          <p>${esc(packLockReason)}</p>
        </div>
        <button type="button" class="btn" style="background:#fff;color:#b91c1c" onclick="pkUnlockPack()">Tôi đã kiểm tra lại — Mở khóa bàn đóng gói</button>
      </div>` : "";

      const leftCol = `<div class="card">
        <div class="head card-head">
          <div><span class="tag info">CV3 · SCAN-TO-VERIFY</span>
            <h2 style="margin-top:4px">Đơn ${esc(curSo.so_no)} — ${esc(curSo.customer)}</h2>
            <p class="sub">Giỏ ${esc(curSo.tote_code || "-")} · Cut-off ${esc(curSo.cutoff_slot || "16:00")} · ${esc(STORE[curSo.storage] || curSo.storage)}</p></div>
          <span class="tag ${allVerified ? "ok" : "warn"}">${allVerified ? "✓ Đủ 100% SL" : `Còn thiếu ${remQty} thùng`}</span>
        </div>
        ${hbar("Tiến độ quét đối chiếu 100%", Math.round((verQty / Math.max(1, curSo.qty)) * 100), `${verQty}/${curSo.qty} thùng`, allVerified ? "ok" : "info")}
        <div style="margin:12px 0">
          ${table(["Sản phẩm & Barcode", "Lô FEFO", "Cần đóng*", "Đã quét*"], (curSo.picks || []).map((k) => `<tr>
            <td><b>${esc(curSo.sku)}</b> ${esc(curSo.name)}<small>EAN: ${esc(curSo.barcode || curSo.sku)}</small></td>
            <td><b>${esc(k.batch_no)}</b><small>HSD ${dmy(k.exp)}</small></td>
            <td class="r">${num(k.qty)}</td>
            <td class="r"><b style="color:${k.verified_qty >= k.qty ? "var(--ok)" : "var(--warn)"}">${num(k.verified_qty)}</b></td>
          </tr>`).join(""))}
        </div>
        ${can("so.pack") && !allVerified ? `<div class="pk-scan-grid" style="grid-template-columns:1.6fr .7fr">
          <label>Quét mã SKU / Barcode sản phẩm
            <input id="pkPackSku" value="${esc(curSo.sku)}" ${packLockReason ? "disabled" : ""} placeholder="Quét hoặc nhập ${esc(curSo.sku)}">
          </label>
          <label>SL quét
            <input id="pkPackQty" type="number" min="1" value="${remQty}" ${packLockReason ? "disabled" : ""}>
          </label>
        </div>
        <div class="tools" style="margin-top:10px;justify-content:space-between;flex-wrap:wrap">
          <div class="tools">
            ${can("vision.scan") ? `<button type="button" class="btn sm ghost" ${packLockReason ? "disabled" : ""} onclick="pkCameraScan('pkPackSku')">📷 Quét CV</button>` : ""}
            <button type="button" class="btn sm ghost" onclick="pkVerifyScan(${curSo.id}, {sku_code:'SKU-NHAM-999', qty:1})">Thử quét nhầm SKU</button>
            <button type="button" class="btn sm ghost" onclick="pkVerifyScan(${curSo.id}, {sku_code:'${esc(curSo.sku)}', qty:${remQty + 5}})">Thử quét dư SL</button>
            <button type="button" class="btn sm red" onclick="pkPackQcFail(${curSo.id}, '${esc(curSo.so_no)}')">Báo lỗi QC</button>
          </div>
          <button type="button" class="btn ok" ${packLockReason ? "disabled" : ""} onclick="pkVerifyScan(${curSo.id})">✓ Quét xác thực</button>
        </div>` : `<div class="callout ok">✓ Đã quét xác thực 100% đúng mã hàng và số lượng! Mời hoàn tất vật tư, cân kiện và in nhãn nhiệt A6 ở cột bên phải.</div>`}
      </div>`;

      const rightCol = `<div class="card">
        <div class="head card-head">
          <div><span class="tag ${allVerified ? "ok" : ""}">CV4 · ĐÓNG GÓI &amp; NHÃN A6</span>
            <h2 style="margin-top:4px">Vật tư, Cân điện tử &amp; Vận đơn</h2></div>
          <button type="button" class="btn sm ghost" onclick="pkPrintA6(${curSo.id})">🖨 In 2 trang A6</button>
        </div>
        <div class="callout info" style="margin-bottom:10px">
          <b>Gợi ý vật tư thông minh:</b> ${curSo.storage === "chilled" || curSo.storage === "frozen" ? "Hàng lạnh → ưu tiên Thùng xốp + Đá gel (ICE-BOX)." : (curSo.fragile ? "Hàng dễ vỡ → ưu tiên Thùng chống sốc (BOX-M/L) + tem 🍷." : "Hàng tiêu chuẩn → chọn thùng phù hợp tải trọng.")}
        </div>
        <label>Chọn vật tư đóng gói (tự động trừ tồn kho vật tư khi chốt)
          <select id="pkMatCode">${mats.map((m) => `<option value="${esc(m.code)}" ${m.code === recMat ? "selected" : ""}>${esc(m.code)} · ${esc(m.name)} (${esc(m.dims)}, tối đa ${m.max_kg}kg — tồn ${num(m.stock)})</option>`).join("")}</select>
        </label>
        <div style="display:grid;grid-template-columns:1fr auto;gap:8px;align-items:end;margin-top:8px">
          <label style="margin:0">Trọng lượng sau đóng gói (kg)
            <input id="pkWeight" type="number" step="0.01" min="0.1" value="${estKg}">
          </label>
          <button type="button" class="btn ghost" onclick="pkWeighScale(${curSo.id})">⚖ Đọc cân điện tử</button>
        </div>
        <div style="display:grid;grid-template-columns:1fr auto;gap:8px;align-items:end;margin-top:8px">
          <label style="margin:0">Quét lại mã vận đơn (Tracking Code) vừa in để chốt
            <input id="pkTracking" value="${esc(defTrk)}" placeholder="Vd: ${esc(defTrk)}">
          </label>
          <button type="button" class="btn ghost" onclick="pkGenTracking('${esc(curSo.so_no)}')">Quét vận đơn</button>
        </div>
        <div class="tools" style="margin-top:14px;justify-content:flex-end">
          <button type="button" class="btn ghost" onclick="pkPrintA6(${curSo.id})">🖨 Xem &amp; In nhãn nhiệt A6</button>
          ${can("so.pack") ? `<button type="button" class="btn ok" ${allVerified && !packLockReason ? "" : "disabled"} onclick="pkCompletePack(${curSo.id})">✓ Hoàn tất đóng gói &amp; Chuyển Xuất kho</button>` : ""}
        </div>
      </div>`;

      bodyHtml = `<div class="card" style="padding:12px 16px"><div class="tools" style="flex-wrap:wrap"><b>Hàng chờ bàn đóng gói (${packQueue.length}):</b> ${queuePills}</div></div>
        ${lockBanner}
        <div class="pk-pack-grid">${leftCol}${rightCol}</div>`;
    }

  // ===== TAB CV5: GIÁM SÁT CUT-OFF SLA, NĂNG SUẤT & TỒN VẬT TƯ =====
  } else {
    const cutCards = (sla.cutoffs || []).map((c) => {
      const cd = cutoffCountdown(c.slot);
      const pending = c.waiting_pick + c.picking + c.packing;
      const risk = pending > 0 && (cd.mins <= 90 || c.issue > 0);
      return `<div class="card" style="margin:0;border-left:4px solid var(--${risk ? "bad" : cd.cls})">
        <div class="head card-head" style="margin-bottom:6px">
          <h3>Chuyến Cut-off ${esc(c.slot)}</h3>
          <span class="tag ${cd.cls}">${esc(cd.label)}</span>
        </div>
        <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:6px;text-align:center;font-size:.82rem">
          <div><small>Chờ soạn</small><br><b>${c.waiting_pick}</b></div>
          <div><small>Đang lấy</small><br><b>${c.picking}</b></div>
          <div><small>Đóng gói</small><br><b>${c.packing}</b></div>
          <div><small>Đã xong</small><br><b style="color:var(--ok)">${c.done}</b></div>
        </div>
        ${risk ? `<div class="callout bad" style="margin:8px 0 0;padding:6px 8px;font-size:.78rem">⚠ Còn ${pending} đơn chưa đóng gói xong sát giờ Cut-off (${c.issue} lỗi)!</div>` : ""}
      </div>`;
    }).join("");

    const staffRows = (sla.staff || []).map((s) => `<tr>
      <td><b>${esc(s.name)}</b></td>
      <td class="r">${num(s.lists)}</td>
      <td class="r"><b style="color:var(--ok)">${num(s.done_lists)}</b></td>
      <td class="r">${s.lists ? Math.round((s.done_lists / s.lists) * 100) : 0}%</td>
    </tr>`).join("");

    const matRows = mats.map((m) => `<tr>
      <td><b>${esc(m.code)}</b> · ${esc(m.name)}<small>${esc(m.dims)} · tối đa ${m.max_kg} kg</small></td>
      <td>${m.for_cold ? `<span class="tag info">❄️ Giữ nhiệt</span>` : ""} ${m.for_fragile ? `<span class="tag warn">🍷 Chống sốc</span>` : ""}</td>
      <td class="r"><b>${num(m.stock)}</b></td>
      <td class="r">${num(m.min_stock)}</td>
      <td>${m.stock <= m.min_stock ? `<span class="tag bad">Sắp hết vật tư</span>` : `<span class="tag ok">Đủ dùng</span>`}</td>
    </tr>`).join("");

    const issueRows = issues.map((i) => `<tr>
      <td>${dmyt(i.created_at)}</td>
      <td><b>${esc(i.so_no || "-")}</b><small>${i.zone && i.bin ? `${esc(i.zone)}-${String(i.bin).padStart(2, "0")}` : "Bàn đóng gói"}</small></td>
      <td>${esc(i.reason)}<small>Cần ${num(i.expected_qty)} · Thực tế ${num(i.actual_qty)}</small></td>
      <td><span class="tag ${i.status === "resolved" ? "ok" : "bad"}">${i.status === "resolved" ? "Đã đổi kệ dự phòng" : "Đang mở / Chờ xử lý"}</span></td>
      <td>${esc(i.created_by || "-")}</td>
    </tr>`).join("");

    bodyHtml = `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(270px,1fr));gap:12px;margin-bottom:14px">${cutCards}</div>
      <div class="kpis">
        ${kpi("Order Cycle Time TB", `${sla.avg_cycle_min} phút`, "Từ lúc lấy hàng đến khi chốt đóng gói")}
        ${kpi("Tỷ lệ chính xác (Accuracy)", `${sla.accuracy_rate}%`, "Đơn hoàn tất không phát sinh sự cố")}
        ${kpi("Pick List đã phát hành", pls.length, `${pls.filter((p) => p.status === "completed").length} hoàn tất`)}
        ${kpi("Sự cố ghi nhận", issues.length, `${issues.filter((i) => i.status === "open").length} sự cố đang mở`)}
      </div>
      <div style="display:grid;grid-template-columns:1fr 1.4fr;gap:14px">
        <div class="card"><h2>Năng suất nhân viên (Picker)</h2>${table(["Nhân viên", "Số Pick List*", "Hoàn tất*", "Tỷ lệ*"], staffRows)}</div>
        <div class="card"><h2>Tồn kho vật tư đóng gói (Pack Materials)</h2>${table(["Vật tư & Kích thước", "Đặc tính", "Tồn kho*", "Định mức*", "Trạng thái"], matRows)}</div>
      </div>
      <div class="card"><h2>Nhật ký sự cố tại kệ &amp; lỗi QC bàn đóng gói</h2>
        ${table(["Thời điểm", "Đơn / Vị trí", "Chi tiết sự cố", "Trạng thái", "Người báo"], issueRows)}</div>`;
  }

  return `<div class="head">
      <div><h1>Soạn hàng &amp; Đóng gói (Nhóm 3 · CV1–CV5)</h1>
        <p class="sub">Lập Pick List FEFO (Single/Batch/Zone) → Quét kệ S-Shape → Scan-to-Verify chống sai sót → Vật tư, Cân &amp; In nhãn nhiệt A6 → Giám sát Cut-off SLA</p></div>
      <div class="tools">${can("so.create") ? `<button class="btn" onclick="pkNewOrder()">+ Tạo đơn bán (SO)</button>` : ""}</div>
    </div>
    ${pipeline}${tabs}${bodyHtml}`;
}

Object.assign(window, {
  pkTab, pkSetMode, pkSelectPl, pkSelectPack, pkUnlockPack, pkToggleSo, pkSelectAllNew,
  pkNewOrder, pkCreateList, pkScanStop, pkFillCorrectStop, pkCameraScan, pkOpenIssueModal,
  pkVerifyScan, pkPackQcFail, pkWeighScale, pkGenTracking, pkCompletePack, pkPrintA6,
});

export const page = { perm: ["so.view"], id: "pick", name: "Soạn & đóng gói", desc: "Lấy hàng FEFO, đóng gói, nhãn A6", icon: "pick", render, wide: true };
