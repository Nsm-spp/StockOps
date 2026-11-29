// Feature: Soạn hàng & Đóng gói (Nhóm 3 Picking & Packing: CV1–CV5).
import { api, can, table, confirmBox, openModal, closeModal, kpi, hbar, soTag, pickList, loc, dmy, dmyt, num, esc, toast } from "../core.js";

let data = null;
let tab = "cv1";
let selSos = new Set();
let selPlId = null;
let selPackSoId = null;
let packErr = "";

const CH_NAME = { sieuthi: "Siêu thị", daily: "Đại lý", taphoa: "Tạp hóa" };
const PRIO_LABEL = {
  express: ["Hỏa tốc", "bad"],
  same_day: ["Trong ngày", "warn"],
  standard: ["Tiêu chuẩn", "ok"],
};
const PACK_ST = {
  waiting_pick: ["Chờ soạn", "warn"],
  picking: ["Đang lấy hàng", "info"],
  waiting_pack: ["Chờ đóng gói", "info"],
  packing: ["Đang đóng gói", "warn"],
  packed: ["Sẵn sàng giao", "ok"],
  issue: ["Báo lỗi", "bad"],
};

function pkTab(t) { tab = t; packErr = ""; window.route(); }

function pkToggleSo(id, checked) {
  if (checked) selSos.add(id);
  else selSos.delete(id);
}

// Modal CV1: Tạo lệnh lấy hàng (Single / Batch / Zone) & phân công Picker
function pkCreateListModal() {
  const chosen = [...selSos].filter((id) => data.orders.some((o) => o.id === id && o.status === "new"));
  if (!chosen.length) return toast("Hãy tick chọn ít nhất 1 đơn ở trạng thái Mới", false);
  const pickerOpts = (data.pickers || []).map((u) => `<option value="${esc(u.name)}">${esc(u.name)} (${esc(u.username)})</option>`).join("");
  openModal(`<h2>Tạo lệnh lấy hàng (Create Pick List)</h2>
    <p class="sub">Đã chọn <b>${chosen.length}</b> đơn hàng. Chọn phương thức lấy hàng & phân công nhân viên:</p>
    <form id="pkPlForm" style="margin-top:10px">
      <label>Phương thức lấy hàng
        <select name="method">
          <option value="batch">Lấy gom nhóm (Batch Picking) — Gộp SKU nhiều đơn</option>
          <option value="single">Lấy đơn lẻ (Single Picking) — Đơn hỏa tốc / cồng kềnh</option>
          <option value="zone">Lấy theo vùng (Zone Picking) — Tách theo khu kho</option>
        </select>
      </label>
      <label>Nhân viên kho phụ trách (Picker)
        <select name="assignee">${pickerOpts || `<option value="Nhân viên kho">Nhân viên kho</option>`}</select>
      </label>
      <div class="acts"><button type="button" class="btn ghost" onclick="closeModal()">Hủy</button><button class="btn">Xác nhận & Phân công</button></div>
    </form>`);
  document.getElementById("pkPlForm").onsubmit = async (e) => {
    e.preventDefault();
    try {
      const v = Object.fromEntries(new FormData(e.target));
      const res = await api("/picking/lists", "POST", { so_ids: chosen, method: v.method, assignee: v.assignee });
      selSos.clear();
      selPlId = res.pick_list_id;
      tab = "cv2";
      closeModal();
      toast(`Đã tạo ${res.pick_no} & sắp xếp lộ trình S-Shape`);
      window.route();
    } catch (x) { toast(x.message, false); }
  };
}

// CV2: Quét xác nhận Bin Barcode + SKU Barcode tại kệ
async function pkScanStop(plId, pickId) {
  const bin_code = document.getElementById("pkBinIn")?.value || "";
  const sku_code = document.getElementById("pkSkuIn")?.value || "";
  const qty = Number(document.getElementById("pkQtyIn")?.value || 0);
  try {
    const res = await api(`/picking/lists/${plId}/scan-stop`, "POST", { pick_id: pickId, bin_code, sku_code, qty });
    toast(res.pl_done ? "Đã hoàn thành toàn bộ Pick List!" : "✓ Đúng vị trí & SKU — đã chuyển chặng tiếp theo");
    if (res.pl_done) tab = "cv34";
    window.route();
  } catch (x) { toast(x.message, false); }
}

// CV2: Modal Báo cáo sự cố tại kệ
function pkIssueModal(plId, pickId, locStr, maxQty) {
  openModal(`<h2 style="color:var(--bad)">Báo cáo sự cố ngay tại kệ (${esc(locStr)})</h2>
    <form id="pkIssForm">
      <label>Lý do sự cố
        <select name="reason">
          <option value="Hết hàng tại kệ">Hết hàng tại kệ</option>
          <option value="Hàng hư hỏng / rách vỡ / hết hạn">Hàng hư hỏng / rách vỡ / hết hạn</option>
          <option value="Sai vị trí lưu trữ">Sai vị trí lưu trữ</option>
        </select>
      </label>
      <label>Số lượng thực tế lấy được (nhỏ hơn ${maxQty})
        <input name="actual_qty" type="number" min="0" max="${maxQty - 1}" value="0" required>
      </label>
      <div class="acts"><button type="button" class="btn ghost" onclick="closeModal()">Hủy</button><button class="btn red">Gửi báo cáo & Tìm kệ dự phòng</button></div>
    </form>`);
  document.getElementById("pkIssForm").onsubmit = async (e) => {
    e.preventDefault();
    try {
      const v = Object.fromEntries(new FormData(e.target));
      const res = await api(`/picking/lists/${plId}/report-issue`, "POST", {
        pick_id: pickId, reason: v.reason, actual_qty: Number(v.actual_qty),
      });
      closeModal();
      toast(res.message, !!res.reassigned_spot);
      window.route();
    } catch (x) { toast(x.message, false); }
  };
}

// CV3: Gọi đơn vào bàn đóng gói bằng mã Tote / SO
function pkFindTote() {
  const q = (document.getElementById("pkToteSearch")?.value || "").trim().toUpperCase();
  if (!q) return;
  const hit = data.orders.find((o) =>
    o.status === "picked" && ((o.tote_code || "").toUpperCase() === q || o.so_no.toUpperCase() === q));
  if (!hit) return toast("Không tìm thấy đơn đã soạn khớp mã Tote / SO này", false);
  selPackSoId = hit.id;
  packErr = "";
  window.route();
}

// CV3: Scan-to-Verify từng món hoặc Báo lỗi QC
async function pkVerifyScan(soId, qty = 1, qcFail = false) {
  const sku_code = qcFail ? "" : (document.getElementById("pkVerifySku")?.value || "");
  try {
    packErr = "";
    const res = await api(`/packing/orders/${soId}/verify`, "POST", { sku_code, qty, qc_fail: qcFail });
    toast(qcFail ? "Đã báo lỗi QC — yêu cầu Picker đổi hàng" : (res.done ? "✓ Đủ 100% sản phẩm — sẵn sàng in nhãn A6" : `Đã quét ${res.verified}/${res.total}`));
    window.route();
  } catch (x) {
    packErr = x.message;
    toast(x.message, false);
    window.route();
  }
}

// CV4: In Phiếu đóng gói & Vận đơn chuẩn khổ nhiệt A6
function pkPrintA6(soId) {
  const o = data.orders.find((x) => x.id === soId);
  if (!o) return;
  const track = document.getElementById("pkTrackIn")?.value || o.tracking_code || `TRK-${o.so_no}`;
  const weight = document.getElementById("pkWeightIn")?.value || o.pack_weight_kg || ((o.weight_kg || 8) * o.qty).toFixed(1);
  const w = window.open("", "_blank", "width=480,height=640");
  if (!w) return toast("Trình duyệt đang chặn popup in", false);
  const icons = [
    o.fragile ? "🍷 HÀNG DỄ VỠ — XẾP NHẸ TAY" : "",
    o.storage === "frozen" ? "❄ ĐÔNG LẠNH ≤ -18°C" : (o.storage === "chilled" ? "❄ HÀNG MÁT 2–8°C" : ""),
  ].filter(Boolean).join(" · ");
  w.document.write(`<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><title>Vận đơn A6 ${esc(o.so_no)}</title>
    <style>body{font-family:"Segoe UI",sans-serif;padding:14px;color:#111;width:105mm;margin:auto;border:1px dashed #666}
    h2{margin:0 0 6px;font-size:15px}table{width:100%;border-collapse:collapse;margin:8px 0;font-size:12px}
    th,td{border:1px solid #aaa;padding:5px;text-align:left}.bar{font-family:monospace;background:#f3f4f6;padding:8px;text-align:center;font-size:15px;font-weight:700;letter-spacing:2px;margin:8px 0}
    @media print{.noprint{display:none}body{border:none}}</style></head><body>
    <div style="display:flex;justify-content:space-between;align-items:center">
      <h2>VẬN ĐƠN & PACKING SLIP (A6)</h2>
      <button class="noprint" onclick="window.print()" style="padding:4px 10px;cursor:pointer">In A6</button>
    </div>
    <div>Đơn: <b>${esc(o.so_no)}</b> · Khách: <b>${esc(o.customer)}</b></div>
    <div>Tuyến: <b>${esc(o.route_zone || "Q1")}</b> · Trọng lượng: <b>${esc(weight)} kg</b></div>
    ${icons ? `<div style="margin:6px 0;padding:4px 8px;border:1px solid #b92b2b;font-weight:700;font-size:11px">${esc(icons)}</div>` : ""}
    <div class="bar">|||| || |||| ||| ||||<br>${esc(track)}</div>
    <table><tr><th>SKU</th><th>Sản phẩm</th><th>SL</th></tr>
      <tr><td><b>${esc(o.sku)}</b></td><td>${esc(o.name)}</td><td><b>${num(o.qty)}</b></td></tr></table>
    <small>StockOps WMS · Phiếu đặt bên trong & nhãn dán ngoài thùng</small></body></html>`);
  w.document.close();
}

// CV4: Hoàn tất đóng gói
async function pkCompletePack(soId) {
  const material_code = document.getElementById("pkMatSel")?.value || "";
  const weight_kg = Number(document.getElementById("pkWeightIn")?.value || 0);
  const tracking_code = document.getElementById("pkTrackIn")?.value || "";
  try {
    await api(`/packing/orders/${soId}/complete`, "POST", { material_code, weight_kg, tracking_code });
    toast("✓ Hoàn tất đóng gói! Đơn đã chuyển sang Sẵn sàng giao (Ready to Ship)");
    window.route();
  } catch (x) { toast(x.message, false); }
}

const acts = (o) => [
  o.status === "new" && can("so.pick") ? `<button class="btn sm" onclick="run(() => api('/orders/${o.id}/pick', 'POST'), 'Đã chọn lô theo FEFO')">Soạn FEFO</button>` : "",
  o.status === "picked" && can("so.pick") ? `<button class="btn sm ghost" onclick="run(() => api('/orders/${o.id}/unpick', 'POST'), 'Đã trả hàng giữ, đơn về Mới')">Soạn lại</button>` : "",
  ["new", "picked"].includes(o.status) && can("so.cancel") ? `<button class="btn sm ghost" onclick="soCancel(${o.id})">Hủy</button>` : "",
].join(" ");

async function render() {
  data = await api("/orders");
  const orders = data.orders || [];
  const pls = data.pick_lists || [];
  const mats = data.pack_materials || [];
  const sla = data.sla || { cutoffs: [], avg_cycle_min: 0, accuracy_rate: 100, staff: [] };

  const returned = orders.filter((o) => o.audit_status === "returned");
  const waitingPick = orders.filter((o) => o.status === "new").length;
  const expressCnt = orders.filter((o) => o.status === "new" && o.priority === "express").length;
  const waitingPack = orders.filter((o) => o.status === "picked" && ["waiting_pack", "packing"].includes(o.pack_status)).length;

  const tabs = `<div class="tabs">
    <button class="${tab === "cv1" ? "on" : ""}" onclick="pkTab('cv1')">1. Điều phối & Pick List (${waitingPick})</button>
    <button class="${tab === "cv2" ? "on" : ""}" onclick="pkTab('cv2')">2. Lấy hàng tại kệ (${pls.filter((p) => p.status === "picking").length})</button>
    <button class="${tab === "cv34" ? "on" : ""}" onclick="pkTab('cv34')">3. Bàn đóng gói & Nhãn A6 (${waitingPack})</button>
    <button class="${tab === "cv5" ? "on" : ""}" onclick="pkTab('cv5')">4. Giám sát SLA & Hiệu suất</button>
  </div>`;

  let content = "";
  if (tab === "cv1") {
    const body = orders.map((o) => {
      const pr = PRIO_LABEL[o.priority] || PRIO_LABEL.standard;
      const pkSt = PACK_ST[o.pack_status] || ["Mới", "warn"];
      const chTag = `<span class="tag">${CH_NAME[o.channel] || o.channel} ≥${o.min_shelf_pct || 40}% HSD</span>`;
      const retNote = o.audit_status === "returned"
        ? `<small style="color:var(--bad)"><b>Xuất kho trả về:</b> ${esc(o.audit_note || "Cần soạn lại / hoán đổi lô")}</small>` : "";
      const chk = o.status === "new" && can("so.pick")
        ? `<input type="checkbox" ${selSos.has(o.id) ? "checked" : ""} onchange="pkToggleSo(${o.id}, this.checked)">` : "";
      return `<tr style="${o.priority === "express" && o.status === "new" ? "border-left:4px solid var(--bad);background:#fff8f8" : ""}">
        <td>${chk}</td>
        <td><b>${o.so_no}</b> <span class="tag ${pr[1]}">${pr[0]}</span><small>${esc(o.customer)} · Tuyến ${esc(o.route_zone || "Q1")}</small>${chTag}</td>
        <td>${esc(o.sku)} ${esc(o.name)}${pickList(o)}${retNote}</td>
        <td class="r">${num(o.qty)}</td>
        <td>${dmy(o.due)}<small>Cut-off: ${esc(o.cutoff_slot || "16:00")}</small></td>
        <td>${soTag(o.status)}<small><span class="tag ${pkSt[1]}">${pkSt[0]}</span></small></td>
        <td class="r"><div class="tools" style="justify-content:flex-end">${acts(o)}</div></td></tr>`;
    }).join("");
    content = `<div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;flex-wrap:wrap;gap:8px">
        <h2 style="margin:0">Danh sách đơn bán (Hỏa tốc xếp trên cùng)</h2>
        ${can("so.pick") ? `<button class="btn" onclick="pkCreateListModal()">+ Tạo lệnh lấy hàng (Create Pick List)</button>` : ""}
      </div>
      ${table(["", "Đơn / Ưu tiên", "Sản phẩm / Lô FEFO", "SL*", "Hạn / Cut-off", "Trạng thái", ""], body)}</div>`;
  } else if (tab === "cv2") {
    const activePl = pls.find((p) => p.id === selPlId) || pls.find((p) => p.status === "picking") || pls[0];
    const plOpts = pls.map((p) => `<option value="${p.id}" ${activePl && p.id === activePl.id ? "selected" : ""}>${esc(p.pick_no)} · ${esc(p.method)} · ${esc(p.assignee)} (${esc(p.status)})</option>`).join("");
    const curStop = activePl ? activePl.stops.find((s) => s.picked_qty < s.qty) : null;

    const scanPanel = curStop ? `<div class="card" style="border:2px solid var(--primary)">
      <h2>Chặng #${curStop.step}: ${esc(curStop.so_no)} · <span class="loc">${esc(curStop.bin_code)}</span></h2>
      <p><b>${esc(curStop.sku)}</b> — ${esc(curStop.name)} · Lô FEFO khóa cứng: <span class="loc">${esc(curStop.batch_no)}</span> (HSD ${dmy(curStop.exp)})</p>
      <p>Cần lấy: <b>${num(curStop.qty - curStop.picked_qty)}</b> / ${num(curStop.qty)} thùng (tại ô <span class="loc">${esc(curStop.loc)}</span> · ${esc(curStop.spot)})</p>
      <div class="tools" style="margin-top:10px">
        <input id="pkBinIn" placeholder="Quét mã kệ (${esc(curStop.loc)} hoặc ${esc(curStop.bin_code)})" value="${esc(curStop.loc)}" style="flex:1;min-width:180px">
        <input id="pkSkuIn" placeholder="Quét mã SKU (${esc(curStop.sku)})" value="${esc(curStop.sku)}" style="flex:1;min-width:160px">
        <input id="pkQtyIn" type="number" min="1" max="${curStop.qty - curStop.picked_qty}" value="${curStop.qty - curStop.picked_qty}" style="width:90px">
      </div>
      <div class="tools" style="justify-content:space-between;margin-top:12px">
        ${can("so.pick") ? `<button class="btn red sm" onclick="pkIssueModal(${activePl.id}, ${curStop.pick_id}, '${esc(curStop.loc)}', ${curStop.qty - curStop.picked_qty})">⚠ Báo cáo sự cố tại kệ</button>
          <button class="btn ok" onclick="pkScanStop(${activePl.id}, ${curStop.pick_id})">✓ Xác nhận đã lấy & Sang kệ tiếp theo</button>` : ""}
      </div>
    </div>` : (activePl ? `<div class="callout ok">✓ Pick List <b>${esc(activePl.pick_no)}</b> đã lấy đủ 100% các chặng! Chuyển sang tab <b>Bàn đóng gói</b> để Scan-to-Verify.</div>` : `<div class="callout info">Chưa có Pick List nào — hãy chọn đơn ở Tab 1 và bấm Tạo lệnh lấy hàng.</div>`);

    const stopRows = (activePl?.stops || []).map((s) => `<tr>
      <td><b>#${s.step}</b></td><td><span class="tag ${s.zone === "CHL" || s.zone === "FRZ" ? "info" : ""}">${esc(s.phase)}</span></td>
      <td>${loc(s.zone, s.bin)}<small>${esc(s.bin_code)}</small></td>
      <td><b>${esc(s.so_no)}</b> · ${esc(s.sku)}<small>Lô ${esc(s.batch_no)}</small></td>
      <td class="r"><b>${num(s.picked_qty)} / ${num(s.qty)}</b></td>
      <td>${s.picked_qty >= s.qty ? `<span class="tag ok">Đã lấy</span>` : `<span class="tag warn">Chờ quét</span>`}</td></tr>`).join("");

    content = `<div class="card">
      <div class="tools" style="justify-content:space-between">
        <h2 style="margin:0">Chọn Pick List đang thực hiện</h2>
        <select style="min-width:280px" onchange="selPlId=Number(this.value); window.route()">${plOpts || "<option>Chưa có Pick List</option>"}</select>
      </div></div>
      ${scanPanel}
      <div class="card"><h2>Lộ trình lấy hàng S-Shape (Khô trước → Hàng lạnh lấy cuối)</h2>
        ${table(["Thứ tự", "Chặng", "Vị trí kệ", "Đơn / Lô FEFO", "Đã lấy", "Trạng thái"], stopRows)}</div>`;
  } else if (tab === "cv34") {
    const packCandidates = orders.filter((o) => o.status === "picked");
    const curSo = packCandidates.find((o) => o.id === selPackSoId) || packCandidates.find((o) => o.pack_status !== "packed") || packCandidates[0];
    const verifiedTot = curSo ? curSo.picks.reduce((s, p) => s + (p.verified_qty || 0), 0) : 0;
    const pct = curSo && curSo.qty ? Math.round(verifiedTot / curSo.qty * 100) : 0;
    const allVerified = curSo && curSo.qty > 0 && verifiedTot >= curSo.qty;

    // Gợi ý vật tư đóng gói phù hợp hàng lạnh/dễ vỡ
    const sortedMats = [...mats].sort((a, b) => {
      const coldMatch = (curSo?.storage === "chilled" || curSo?.storage === "frozen") ? (b.for_cold - a.for_cold) : (a.for_cold - b.for_cold);
      const fragMatch = curSo?.fragile ? (b.for_fragile - a.for_fragile) : 0;
      return coldMatch || fragMatch;
    });
    const matOpts = sortedMats.map((m) => `<option value="${esc(m.code)}" ${curSo?.pack_material === m.code ? "selected" : ""}>${esc(m.name)} (${esc(m.dims)}) — Tồn: ${num(m.stock)}</option>`).join("");

    content = `<div class="card">
      <div class="tools">
        <input id="pkToteSearch" placeholder="Quét mã Tote (vd TOTE-01) hoặc mã đơn SO-..." style="flex:1">
        <button class="btn" onclick="pkFindTote()">Gọi đơn vào bàn</button>
        <select onchange="selPackSoId=Number(this.value); packErr=''; window.route()">
          ${packCandidates.map((o) => `<option value="${o.id}" ${curSo && o.id === curSo.id ? "selected" : ""}>${esc(o.so_no)} · ${esc(o.tote_code || "-")} · ${esc(o.customer)}</option>`).join("") || "<option>Chưa có đơn chờ đóng gói</option>"}
        </select>
      </div></div>
      ${packErr ? `<div class="callout bad" style="font-weight:700">${esc(packErr)}</div>` : ""}
      ${curSo ? `<div style="display:grid;grid-template-columns:1.3fr 1fr;gap:16px">
        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
            <h2 style="margin:0">CV3: Scan-to-Verify (${esc(curSo.so_no)})</h2>
            ${can("so.pack") ? `<button class="btn sm red" onclick="pkVerifyScan(${curSo.id}, 0, true)">Báo lỗi QC</button>` : ""}
          </div>
          <div class="tools" style="margin-bottom:10px">
            <input id="pkVerifySku" value="${esc(curSo.sku)}" placeholder="Quét mã vạch sản phẩm..." style="flex:1">
            ${can("so.pack") ? `<button class="btn sm" onclick="pkVerifyScan(${curSo.id}, 1)">+1 Quét đúng</button>
              <button class="btn sm ok" onclick="pkVerifyScan(${curSo.id}, ${Math.max(1, curSo.qty - verifiedTot)})">Quét đủ phần còn lại</button>` : ""}
          </div>
          ${table(["Sản phẩm / Lô", "SL Yêu cầu", "Đã quét", "Tiến độ"], `<tr>
            <td><b>${esc(curSo.sku)}</b> · ${esc(curSo.name)}${pickList(curSo)}</td>
            <td class="r"><b>${num(curSo.qty)}</b></td>
            <td class="r"><b>${num(verifiedTot)} / ${num(curSo.qty)}</b></td>
            <td style="width:160px">${hbar(allVerified ? "Đạt 100%" : "Đang kiểm", pct, `${pct}%`, allVerified ? "ok" : "warn")}</td></tr>`)}
        </div>
        <div class="card">
          <h2>CV4: Đóng gói & Nhãn nhiệt A6</h2>
          <label>Gợi ý vật tư đóng gói (trừ tồn kho)
            <select id="pkMatSel">${matOpts}</select></label>
          <label>Trọng lượng thực tế sau đóng thùng (kg)
            <input id="pkWeightIn" type="number" step="0.1" value="${curSo.pack_weight_kg || ((curSo.weight_kg || 8) * curSo.qty).toFixed(1)}"></label>
          <div class="tools" style="margin:10px 0">
            <button class="btn ghost" onclick="pkPrintA6(${curSo.id})">In phiếu & Vận đơn (Khổ A6)</button>
          </div>
          <label>Quét lại mã vạch Vận đơn vừa in
            <input id="pkTrackIn" value="${esc(curSo.tracking_code || `TRK-${curSo.so_no}`)}" placeholder="Quét lại mã vận đơn..."></label>
          <div class="acts">
            ${can("so.pack") ? `<button class="btn ok" ${allVerified ? "" : "disabled title='Cần quét đủ 100% sản phẩm trước'"} onclick="pkCompletePack(${curSo.id})">Hoàn tất đóng gói (Ready to Ship)</button>` : ""}
          </div>
        </div>
      </div>` : `<div class="callout info">Hiện chưa có đơn đã soạn nào chờ tại Bàn đóng gói.</div>`}`;
  } else {
    const cutRows = (sla.cutoffs || []).map((c) => `<tr>
      <td><b>${esc(c.slot)}</b></td><td class="r">${c.waiting_pick}</td><td class="r">${c.picking}</td>
      <td class="r">${c.packing}</td><td class="r"><b>${c.done}</b></td>
      <td class="r">${c.issue ? `<span class="tag bad">${c.issue} lỗi</span>` : `<span class="tag ok">0</span>`}</td></tr>`).join("");
    const stRows = (sla.staff || []).map((s) => `<tr><td><b>${esc(s.name)}</b></td><td class="r">${s.lists}</td><td class="r">${s.done_lists}</td></tr>`).join("");
    const issRows = (data.issues || []).map((i) => `<tr><td><b>${esc(i.so_no || "-")}</b></td><td>${esc(i.zone ? `${i.zone}-${String(i.bin).padStart(2, "0")}` : "Bàn đóng gói")}</td>
      <td>${esc(i.reason)}</td><td class="r">${i.actual_qty}/${i.expected_qty}</td>
      <td><span class="tag ${i.status === "resolved" ? "ok" : "bad"}">${i.status === "resolved" ? "Đã đổi kệ" : "Đang mở"}</span></td></tr>`).join("");
    content = `<div class="card"><h2>CV5: Theo dõi SLA theo khung giờ Cut-off (12:00 · 16:00 · 20:00)</h2>
      ${table(["Khung Cut-off", "Chờ soạn", "Đang lấy", "Đang đóng", "Đã xong", "Sự cố"], cutRows)}</div>
      <div style="display:grid;grid-template-columns:1fr 1.2fr;gap:16px">
        <div class="card"><h2>Năng suất nhân viên (Picker)</h2>${table(["Nhân viên", "Tổng Pick List", "Hoàn thành"], stRows)}</div>
        <div class="card"><h2>Nhật ký sự cố tại kệ & QC</h2>${table(["Đơn", "Vị trí", "Lý do", "SL thực", "Trạng thái"], issRows)}</div>
      </div>`;
  }

  return `<div class="head"><div><h1>Soạn hàng & Đóng gói</h1>
    <p class="sub">Quy trình 5 bước: Tạo Pick List (Batch/Single/Zone) → Quét lấy hàng FEFO tại kệ → Scan-to-Verify & Vật tư A6 → Giám sát SLA Cut-off</p></div></div>
    <div class="kpis">
      ${kpi("Đơn chờ soạn (Hỏa tốc)", `${expressCnt} / ${waitingPick}`, "Hỏa tốc ưu tiên lên đầu")}
      ${kpi("Chờ đóng gói", waitingPack, "Tại Bàn đóng gói (Packing Station)")}
      ${kpi("Order Cycle Time", `${sla.avg_cycle_min} phút`, "Trung bình từ Pick → Đóng xong")}
      ${kpi("Order Accuracy Rate", `${sla.accuracy_rate}%`, "Tỷ lệ đơn không phát sinh sự cố")}
    </div>
    ${returned.length ? `<div class="callout bad"><b>Có ${returned.length} đơn bị bộ phận Xuất kho trả về:</b> kiểm tra cột sản phẩm bên dưới để đổi lô đạt chuẩn % HSD kênh khách hàng.</div>` : ""}
    ${tabs}${content}`;
}

const soCancel = (id) => confirmBox("Hủy đơn này? Hàng đang giữ cho đơn sẽ được trả về kho.", () => api(`/orders/${id}/cancel`, "POST"));
Object.assign(window, {
  pkTab, pkToggleSo, pkCreateListModal, pkScanStop, pkIssueModal,
  pkFindTote, pkVerifyScan, pkPrintA6, pkCompletePack, soCancel,
  set selPlId(v) { selPlId = v; }, set selPackSoId(v) { selPackSoId = v; }, set packErr(v) { packErr = v; },
});

export const page = { perm: ["so.pick", "so.pack", "so.cancel"], id: "pick", name: "Soạn hàng", desc: "Pick List, FEFO & đóng gói", icon: "pick", render };
