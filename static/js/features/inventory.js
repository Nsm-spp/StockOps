// Feature: Lưu trữ & Kiểm soát tồn kho (Nhóm 2: CV1–CV5) — Tiếp nhận bàn giao xếp kệ từ Nhóm 1, Tinh chỉnh công thức Slotting, Dự báo & Lập Phiếu Yêu cầu Đặt hàng gửi Bộ phận Mua hàng, Kiểm kê RCA, SLOB.
import { api, can, me, icon, loc, table, form, kpi, hbar, capCls, expTag, openModal, closeModal, dmy, dmyt, num, vnd, esc, STORE, toast, today, tienBangChu, ngayThangNam } from "../core.js";

let tab = "lots";
let inv = null;
let intel = null;
let prods = [];
let slotRes = null;
let showAllLots = false;
let selectedCountBids = new Set();

// Bộ tham số công thức do Nhóm 2 tự tinh chỉnh cho từng nghiệp vụ (CV1, CV2, CV3, CV5)
const DEFAULT_INTEL_CFG = {
  min_roi: 1.5, reslot_fefo_days: 30, move_cost: 18, target_max_level: 1,
  horizon: 14, model_override: "auto", sl_a: 98, sl_b: 95, sl_c: 90, cover_days: 7, hold_rate: 18,
  rw_val: 25, rw_freq: 20, rw_err: 15, rw_exp: 15, rw_frag: 10, rw_ops: 15, min_risk: 0,
  fast_dio: 14, slow_dio: 45, cov_dry: 21, cov_cold: 10, promo_rec_pct: 70, exp_buf_days: 3,
};
let intelCfg = { ...DEFAULT_INTEL_CFG };

const QC_TAG = { ok: ["Đạt QC", "ok"], hold: ["Chờ kiểm (Hold)", "warn"], quarantine: ["Cách ly QC", "bad"] };
const CNT_TAG = {
  open: ["Đang kiểm (Khóa vị trí)", "info"], recount: ["Yêu cầu đếm lại (Recount)", "warn"],
  pending_approve: ["Chờ phê duyệt", "bad"], approved: ["Đã duyệt", "ok"], rejected: ["Từ chối", ""],
};
const PR_TAG = {
  pending: ["Chờ Quản lý kho duyệt", "warn"],
  approved: ["Đã duyệt — Chuyển Bộ phận Mua hàng", "ok"],
  rejected: ["Đã từ chối", "bad"],
};
const SLOB_ACT_TAG = {
  dispose: ["Phiếu hủy hàng (03-HH)", "bad"],
  promo_push: ["Đẩy xả FEFO / Khuyến mãi", "warn"],
  re_slot_front: ["Dời ra kệ mặt trước", "info"],
};
const SLOB_ST_TAG = {
  pending: ["Chờ Quản lý kho duyệt hủy", "warn"],
  approved: ["Đã duyệt xuất hủy", "ok"],
  applied: ["Nhóm 2 đã chốt thực thi", "ok"],
  rejected: ["Đã từ chối", "bad"],
};

function invTab(t) { tab = t; window.route(); }
function invToggleLots() { showAllLots = !showAllLots; window.route(); }

function applyIntelForm(e) {
  e.preventDefault();
  const fd = Object.fromEntries(new FormData(e.target));
  Object.assign(intelCfg, fd);
  toast("Đã áp dụng bộ tham số công thức của Nhóm 2");
  window.route();
}

function resetIntelSection(section) {
  const keysBySec = {
    reslot: ["min_roi", "reslot_fefo_days", "move_cost", "target_max_level"],
    rop: ["horizon", "model_override", "sl_a", "sl_b", "sl_c", "cover_days", "hold_rate"],
    risk: ["rw_val", "rw_freq", "rw_err", "rw_exp", "rw_frag", "rw_ops", "min_risk"],
    slob: ["fast_dio", "slow_dio", "cov_dry", "cov_cold", "promo_rec_pct", "exp_buf_days"],
  };
  for (const k of (keysBySec[section] || [])) intelCfg[k] = DEFAULT_INTEL_CFG[k];
  toast("Đã khôi phục tham số mặc định");
  window.route();
}

function invAdj(id) {
  const b = inv.batches.find((x) => x.id === id);
  form(`Điều chỉnh lô ${b.batch_no} (đang có ${b.qty} thùng)`, [
    { k: "delta", label: "Số thay đổi (âm để giảm, vd -5)", type: "number", val: -1 },
    { k: "note", label: "Lý do điều chỉnh của Nhóm 2", val: "Kiểm tra thực tế phát hiện hao hụt" },
  ], (v) => api(`/inventory/${id}/adjust`, "POST", v), "Xác nhận điều chỉnh");
}

// Quyết định trạng thái QC của 1 lô (kèm thông tin môi trường & nút chuyển sang lập Phiếu hủy nếu hỏng/hết hạn)
function invQc(id) {
  const b = inv.batches.find((x) => x.id === id);
  if (!b) return;
  const [qlb, qcls] = QC_TAG[b.q_status] || [b.q_status, ""];
  openModal(`<div class="head card-head" style="margin-bottom:8px">
      <h2>Quyết định Trạng thái Chất lượng (QC) — Lô ${esc(b.batch_no)}</h2>
      <span class="tag ${qcls}">Hiện tại: ${qlb}</span>
    </div>
    <div class="pnk-specs">
      <div><small>Sản phẩm</small><b>${esc(b.sku)}</b><small>${esc(b.name)}</small></div>
      <div><small>Vị trí &amp; Bảo quản</small><b>${b.zone && b.bin ? `${b.zone}-${String(b.bin).padStart(2, "0")}` : "Chờ xếp kệ"}</b><small>${STORE[b.storage]}</small></div>
      <div><small>Tồn / Đang giữ đơn</small><b>${num(b.qty)} thùng</b><small>Đang giữ: ${num(b.reserved)} thùng</small></div>
      <div><small>Hạn sử dụng</small><b>${dmy(b.exp)}</b><small>Còn ${b.shelf_pct}% vòng đời</small></div>
    </div>
    <form id="qcSingleForm">
      <label>Quyết định phân loại QC của Nhóm 2
        <select name="q_status">
          <option value="ok" ${b.q_status === "ok" ? "selected" : ""}>Đạt chuẩn QC — Mở khóa cho phép xuất FEFO</option>
          <option value="hold" ${b.q_status === "hold" ? "selected" : ""}>Tạm giữ chờ kiểm tra (Hold) — Tạm ngưng xuất FEFO</option>
          <option value="quarantine" ${b.q_status === "quarantine" ? "selected" : ""}>Cách ly nghiêm ngặt (Quarantine) — Hàng lỗi / hết hạn / chờ hủy</option>
        </select>
      </label>
      <label>Căn cứ / Ghi chú quyết định của Nhóm 2
        <input name="note" value="Nhóm 2 kiểm tra cảm quan &amp; điều kiện bảo quản thực tế" required>
      </label>
      <div class="acts" style="justify-content:space-between;flex-wrap:wrap">
        <button type="button" class="btn ghost" id="btnQcToDispose" ${b.locked || b.qty - b.reserved <= 0 ? "disabled" : ""}>Chuyển sang Lập Phiếu Hủy Hàng (Mẫu 03-HH) →</button>
        <div class="tools">
          <button type="button" class="btn ghost" onclick="closeModal()">Hủy</button>
          <button class="btn ok">Xác nhận quyết định QC</button>
        </div>
      </div>
    </form>`);
  document.querySelector("#modal .box").classList.add("wide");
  document.getElementById("btnQcToDispose").onclick = () => { closeModal(); openSlobDecisionModal(b.id, b.product_id, "dispose"); };
  document.getElementById("qcSingleForm").onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api(`/inventory/${b.id}/quality`, "POST", Object.fromEntries(new FormData(e.target)));
      closeModal(); toast(`Đã cập nhật trạng thái QC lô ${b.batch_no}`); window.route();
    } catch (err) { toast(err.message, false); }
  };
}

// Quyết định xử lý QC theo danh sách lô do Nhóm 2 chọn (đặc biệt khi khu kho biến động nhiệt độ)
function openBulkQcModal(filterZone = "") {
  const cands = (inv?.batches || []).filter((b) => (!filterZone || b.zone === filterZone) && b.qty > 0);
  if (!cands.length) return toast("Không có lô hàng nào trong khu này để xử lý", false);
  const zObj = (intel?.capacity?.zones || []).find((z) => z.code === filterZone);

  const rowsHtml = cands.map((b) => {
    const [qlb, qcls] = QC_TAG[b.q_status] || [b.q_status, ""];
    const canLock = b.reserved === 0;
    return `<tr>
      <td class="c"><input type="checkbox" data-bqc-id="${b.id}" ${canLock && filterZone && b.q_status === "ok" ? "checked" : ""}></td>
      <td><b>${esc(b.sku)}</b> · ${esc(b.batch_no)}<small>${esc(b.name)}</small></td>
      <td>${b.zone && b.bin ? loc(b.zone, b.bin) : "Chờ xếp"}</td>
      <td>${dmy(b.exp)}<small>${b.shelf_pct}% HSD</small></td>
      <td class="r">${num(b.qty)}${b.reserved ? `<small style="color:var(--warn)">Giữ ${b.reserved}</small>` : ""}</td>
      <td><span class="tag ${qcls}">${qlb}</span></td>
    </tr>`;
  }).join("");

  openModal(`<h2>Quyết định xử lý QC theo danh sách lô ${filterZone ? `— Khu ${esc(filterZone)}` : ""}</h2>
    ${zObj && !zObj.temp_ok ? `<div class="callout warn" style="margin:6px 0 12px"><b>Hệ thống phát hiện biến động môi trường:</b> ${esc(zObj.name)} đang <b>${zObj.temp}°C</b> (ngưỡng ${zObj.tmin}..${zObj.tmax}°C). Hệ thống <b>không tự khóa cứng cả kho</b> — Nhóm 2 hãy kiểm tra thực tế từng dãy kệ và tích chọn đúng các lô cần chuyển sang Chờ kiểm (Hold) hoặc Cách ly.</div>` : `<p class="sub">Nhóm 2 chủ động tích chọn các lô cần chuyển trạng thái chất lượng cùng đợt.</p>`}
    <form id="bulkQcForm">
      <div class="scroll" style="max-height:300px">
        <table class="pnk-tbl">
          <thead><tr><th style="width:40px">Chọn</th><th>SKU / Số lô</th><th>Vị trí</th><th>Hạn dùng</th><th>Tồn</th><th>QC hiện tại</th></tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
      <div class="form-grid" style="margin-top:12px">
        <label>Quyết định chuyển các lô đã chọn sang
          <select name="q_status">
            <option value="hold">Tạm giữ chờ kiểm định (Hold)</option>
            <option value="quarantine">Cách ly nghiêm ngặt (Quarantine)</option>
            <option value="ok">Mở khóa Đạt chuẩn QC (Cho phép xuất FEFO)</option>
          </select>
        </label>
        <label>Ghi chú quyết định của Nhóm 2
          <input name="note" value="${filterZone ? `Khoanh vùng kiểm tra nhiệt độ khu ${filterZone}` : "Rà soát chất lượng định kỳ Nhóm 2"}" required>
        </label>
      </div>
      <div class="acts">
        <button type="button" class="btn ghost" onclick="closeModal()">Đóng</button>
        <button class="btn ok">Áp dụng quyết định cho các lô đã chọn</button>
      </div>
    </form>`);
  document.querySelector("#modal .box").classList.add("xwide");
  document.getElementById("bulkQcForm").onsubmit = async (e) => {
    e.preventDefault();
    const ids = [...document.querySelectorAll("[data-bqc-id]:checked")].map((el) => parseInt(el.dataset.bqcId, 10));
    if (!ids.length) return toast("Hãy tích chọn ít nhất 1 lô hàng", false);
    const v = Object.fromEntries(new FormData(e.target));
    try {
      const res = await api("/inventory/bulk-quality", "POST", { batch_ids: ids, q_status: v.q_status, note: v.note });
      closeModal(); toast(`Đã cập nhật trạng thái QC cho ${res.updated} lô theo quyết định Nhóm 2`); window.route();
    } catch (err) { toast(err.message, false); }
  };
}

// Hộp thoại Điều chuyển 2 đầu & Quyết định Re-slotting: hệ thống gợi ý Top ô trống nhưng Nhóm 2 chọn ô đích cuối cùng
async function invTransferModal(bid, defZone = "", defBin = 0, defReason = "") {
  const b = (inv?.batches || []).find((x) => x.id === bid);
  if (!b) return;
  let sug = null;
  try {
    sug = await api("/storage/slot-suggest", "POST", { product_id: b.product_id, qty: b.qty, exp: b.exp, params: { top_n: 5 } });
  } catch { sug = null; }

  const curLoc = `${b.zone}-${String(b.bin).padStart(2, "0")}`;
  const allBins = (sug?.all_bins || []).filter((x) => x.loc !== curLoc);
  const topBins = (sug?.suggestions || []).filter((x) => x.loc !== curLoc).slice(0, 4);
  const initZone = defZone || topBins[0]?.zone || b.zone;
  const initBin = defBin || topBins[0]?.bin || "";
  const initLoc = initZone && initBin ? `${initZone}-${String(initBin).padStart(2, "0")}` : "";

  const sugRows = topBins.map((s, i) => `<tr>
    <td><b>#${i + 1}</b></td>
    <td><span class="loc">${esc(s.loc)}</span></td>
    <td>${esc(s.spot)}</td>
    <td class="r"><b>${s.score}</b></td>
    <td><small>${(s.reasons || []).slice(0, 2).map(esc).join(" · ")}</small></td>
    <td class="r"><button type="button" class="btn sm ghost" data-tr-pick="${esc(s.zone)}:${s.bin}">Chọn ô này</button></td>
  </tr>`).join("");

  openModal(`<h2>Quyết định Điều chuyển vị trí kệ (Xác nhận 2 đầu) — Lô ${esc(b.batch_no)}</h2>
    <div class="pnk-specs">
      <div><small>Lô đang chọn</small><b>${esc(b.sku)} · ${num(b.qty)} thùng</b><small>${esc(b.name)}</small></div>
      <div><small>Vị trí hiện tại</small><b>${esc(curLoc)}</b><small>Hạng ABC: ${esc(sug?.abc || "-")} · COI ${sug?.coi ?? "-"}</small></div>
      <div><small>Hạn sử dụng</small><b>${dmy(b.exp)}</b><small>Còn ${sug?.left_days ?? "-"} ngày</small></div>
      <div><small>Điều kiện bảo quản</small><b>${STORE[b.storage]}</b><small>Chỉ chuyển sang khu tương thích</small></div>
    </div>
    ${sugRows ? `<h3>Phương án ô đích hệ thống gợi ý để Nhóm 2 tham khảo</h3>
      ${table(["Hạng", "Ô đích", "Tọa độ", "Điểm*", "Lý do", ""], sugRows)}` : ""}
    <form id="trDecForm" class="pane" style="margin-top:12px">
      <h3>Quyết định vị trí đích cuối cùng của Nhóm 2</h3>
      <div class="form-grid">
        <label class="full">Chọn nhanh từ danh sách ô kệ trống hợp lệ
          <select id="trQuickSelect">
            <option value="">-- Hoặc tự nhập Khu đích &amp; Số ô bên dưới --</option>
            ${allBins.map((x) => `<option value="${esc(x.zone)}:${x.bin}" ${x.loc === initLoc ? "selected" : ""}>${esc(x.loc)} — ${esc(x.spot)} (${x.score} điểm)</option>`).join("")}
          </select>
        </label>
        <label>Khu đích chốt cuối cùng<input name="to_zone" id="trZoneIn" value="${esc(initZone)}" required></label>
        <label>Số ô đích chốt cuối cùng<input name="to_bin" id="trBinIn" type="number" min="1" value="${esc(initBin)}" required></label>
        <label class="full">Lý do điều chuyển / Ghi chú quyết định của Nhóm 2
          <input name="note" value="${esc(defReason || (defBin ? "Nhóm 2 duyệt phương án Re-slotting tối ưu kệ" : "Nhóm 2 dồn kệ / điều phối mặt bằng"))}" required>
        </label>
      </div>
      <div class="acts">
        <button type="button" class="btn ghost" onclick="closeModal()">Bỏ qua / Giữ vị trí cũ</button>
        <button class="btn ok">Chốt lệnh Xuất nguồn (Bước 1/2)</button>
      </div>
    </form>`);
  document.querySelector("#modal .box").classList.add("xwide");

  document.querySelectorAll("[data-tr-pick]").forEach((btn) => {
    btn.onclick = () => {
      const [zn, bn] = btn.dataset.trPick.split(":");
      document.getElementById("trZoneIn").value = zn;
      document.getElementById("trBinIn").value = bn;
      document.getElementById("trQuickSelect").value = btn.dataset.trPick;
    };
  });
  document.getElementById("trQuickSelect").onchange = (e) => {
    if (!e.target.value) return;
    const [zn, bn] = e.target.value.split(":");
    document.getElementById("trZoneIn").value = zn;
    document.getElementById("trBinIn").value = bn;
  };
  document.getElementById("trDecForm").onsubmit = async (e) => {
    e.preventDefault();
    const v = Object.fromEntries(new FormData(e.target));
    try {
      await api("/storage/transfers", "POST", { batch_id: bid, to_zone: v.to_zone, to_bin: v.to_bin, note: v.note });
      closeModal(); toast(`Đã phát lệnh điều chuyển lô ${b.batch_no} → ${v.to_zone.toUpperCase()}-${String(v.to_bin).padStart(2, "0")}`); window.route();
    } catch (err) { toast(err.message, false); }
  };
}

async function runSlotSuggest(e) {
  e.preventDefault();
  const fd = Object.fromEntries(new FormData(e.target));
  try {
    slotRes = await api("/storage/slot-suggest", "POST", fd);
    window.route();
  } catch (x) { toast(x.message, false); }
}

// CV2 & CV5: Nhóm 2 quyết định điều chỉnh định mức Tồn an toàn (SS), Lead time & ngưỡng ngày FEFO của từng SKU
function openSkuPolicyModal(pid) {
  const d = (intel?.demand || []).find((x) => x.product_id === pid);
  const p = (prods || []).find((x) => x.id === pid);
  if (!p) return;
  const cands = d?.model_candidates || {};
  const candHtml = Object.keys(cands).length
    ? `<div class="pnk-specs">
        ${Object.entries(cands).map(([m, val]) => `<div><small>Mô hình ${esc(m)}</small><b>${val} thùng/ngày</b><small>${d.model.startsWith(m) ? "✓ Đang áp dụng" : "Tham chiếu"}</small></div>`).join("")}
      </div>`
    : "";

  openModal(`<h2>Quyết định Định mức Tồn an toàn &amp; Tham số Cung ứng — ${esc(p.sku)}</h2>
    <p class="sub">${esc(p.name)} (${STORE[p.storage]}) · Tồn khả dụng hiện tại: <b>${num(d?.av ?? p.stock ?? 0)} thùng</b> · SS thống kê gợi ý: <b>${num(d?.ss_stat ?? p.safety)} thùng</b></p>
    ${candHtml}
    <form id="skuPolForm">
      <div class="form-grid">
        <label>Định mức Tồn an toàn chốt (Safety Stock - thùng)
          <input name="safety" type="number" min="0" value="${d?.base_safety ?? p.safety ?? 50}" required>
        </label>
        <label>Thời gian chờ hàng thực tế (Lead time - ngày)
          <input name="lead_days" type="number" min="1" max="90" value="${d?.lead_days ?? p.lead_days ?? 2}" required>
        </label>
        <label>Ngưỡng cảnh báo cận hạn FEFO (ngày trước hết hạn)
          <input name="fefo_days" type="number" min="1" max="365" value="${d?.fefo_days ?? p.fefo ?? 45}" required>
        </label>
        <label>Lý do điều chỉnh định mức của Nhóm 2
          <input name="note" value="Cập nhật định mức theo tốc độ tiêu thụ thực tế" required>
        </label>
      </div>
      <div class="acts">
        <button type="button" class="btn ghost" onclick="closeModal()">Hủy</button>
        <button class="btn ok">Lưu định mức của Nhóm 2</button>
      </div>
    </form>`);
  document.querySelector("#modal .box").classList.add("wide");
  document.getElementById("skuPolForm").onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api(`/storage/products/${pid}/policy`, "POST", Object.fromEntries(new FormData(e.target)));
      closeModal(); toast(`Đã cập nhật định mức tồn kho cho ${p.sku}`); window.route();
    } catch (err) { toast(err.message, false); }
  };
}

// CV3: Tích chọn nhiều lô để mở đợt kiểm kê chủ động theo quyết định của Nhóm 2
function toggleRiskSelect(bid, checked) {
  if (checked) selectedCountBids.add(bid);
  else selectedCountBids.delete(bid);
  const btn = document.getElementById("btnBatchCount");
  if (btn) btn.textContent = `Mở kiểm kê các lô đã chọn (${selectedCountBids.size})`;
}

async function openSelectedCounts() {
  const ids = [...selectedCountBids];
  if (!ids.length) return toast("Hãy tích chọn ít nhất 1 lô trong bảng ưu tiên rủi ro để mở kiểm kê", false);
  form(`Xác nhận mở đợt kiểm kê cho ${ids.length} lô đã chọn`, [
    { k: "note", label: "Mục tiêu / Ghi chú đợt kiểm kê của Nhóm 2", val: `Kiểm kê chủ động ${ids.length} lô rủi ro cao do Nhóm 2 chọn` },
  ], async (v) => {
    await api("/storage/counts/batch-open", "POST", { batch_ids: ids, note: v.note });
    selectedCountBids.clear();
  }, "Khóa vị trí & Mở kiểm kê");
}

// CV3: Hộp thoại Nhập số đếm thực tế, Đối chiếu giả thuyết RCA & Tự ra quyết định xử lý kiểm kê của Nhóm 2
async function openCountDecisionModal(cid) {
  const c = (inv?.counts || []).find((x) => x.id === cid);
  if (!c) return;
  let qVal = c.q_physical ?? c.q_system;
  let chosenRca = c.confirmed_rca || "";
  let customNote = "";
  let chosenDec = "";

  const refreshPreview = async () => {
    let pv;
    try {
      pv = await api(`/storage/counts/${cid}/rca-preview`, "POST", { q_physical: qVal });
    } catch (e) { return toast(e.message, false); }

    if (!chosenDec || (pv.variance !== 0 && chosenDec === "close_match") || (pv.variance === 0 && chosenDec !== "close_match" && chosenDec !== "recount")) {
      chosenDec = pv.recommended_decision;
    }
    if (!chosenRca || (pv.variance === 0 && chosenRca !== "Khớp tồn kho hệ thống")) {
      chosenRca = pv.candidates[0] || "";
    }

    const varTxt = pv.variance === 0 ? "0 (Khớp 100%)" : `${pv.variance > 0 ? "+" : ""}${num(pv.variance)} thùng (${vnd(Math.abs(pv.val_diff))})`;
    const candOpts = (pv.candidates || []).map((h) =>
      `<option value="${esc(h)}" ${chosenRca === h ? "selected" : ""}>${esc(h)}</option>`).join("");

    openModal(`<div class="head card-head" style="margin-bottom:8px">
        <h2>Nhập số đếm &amp; Quyết định xử lý Kiểm kê — Đợt #${c.id} (${esc(c.sku)})</h2>
        <span class="tag info">Lô ${esc(c.batch_no)} · Ô ${esc(c.zone)}-${String(c.bin).padStart(2, "0")}</span>
      </div>
      <div class="pnk-specs">
        <div><small>Tồn hệ thống lúc chốt (Cut-off)</small><b>${num(pv.q_system)} thùng</b><small>Trạng thái: ${esc(c.status)}</small></div>
        <div><small>Chênh lệch tạm tính</small><b style="color:${pv.variance === 0 ? "var(--ok)" : "var(--bad)"}">${varTxt}</b><small>${pv.tol_ok ? "✓ Nằm trong dung sai" : "⚠ Vượt ngưỡng dung sai"}</small></div>
        <div><small>Cấp thẩm quyền phê duyệt</small><b>${esc(pv.approval_level)}</b><small>Khi có điều chỉnh tồn</small></div>
        <div><small>Quyền của Nhóm 2</small><b>Kết luận RCA &amp; Chọn bước xử lý</b><small>Hệ thống chỉ gợi ý giả thuyết</small></div>
      </div>

      <form id="cntDecForm">
        <div class="form-grid">
          <label>1. Số lượng đếm thực tế tại kệ (thùng)
            <div class="tools">
              <input type="number" id="cntPhyIn" min="0" value="${qVal}" required style="flex:1">
              <button type="button" class="btn sm ghost" id="btnRecalcRca">Phân tích lại độ lệch</button>
            </div>
          </label>
          <label>2. Chọn giả thuyết RCA hệ thống gợi ý (hoặc tự kết luận bên dưới)
            <select id="cntRcaSelect">
              ${candOpts}
              <option value="__custom__" ${!(pv.candidates || []).includes(chosenRca) ? "selected" : ""}>-- Tự nhập nguyên nhân xác thực khác --</option>
            </select>
          </label>
          <label class="full">Kết luận Nguyên nhân gốc rễ (RCA) xác thực tại hiện trường của Nhóm 2
            <input id="cntRcaText" value="${esc(chosenRca)}" required placeholder="Nhập nguyên nhân thực tế Nhóm 2 xác minh tại kệ...">
          </label>
          <label class="full">Ghi chú biên bản / đối chiếu chứng từ kèm theo
            <input id="cntNoteText" value="${esc(customNote)}" placeholder="Vd: Đã đối chiếu phiếu soạn SO-018, phát hiện 2 thùng móp góc kệ dưới...">
          </label>
        </div>

        <div class="pane" style="margin-top:6px">
          <h3>3. Quyết định bước xử lý tiếp theo của Nhóm 2</h3>
          <div style="display:grid;gap:8px">
            ${pv.variance === 0 ? `<label style="display:flex;align-items:center;gap:8px;margin:0;cursor:pointer">
              <input type="radio" name="dec_choice" value="close_match" ${chosenDec === "close_match" ? "checked" : ""} style="width:auto;margin:0">
              <span><b>Khớp số lượng thực tế — Đóng đợt kiểm kê &amp; Mở khóa vị trí kệ ngay</b></span>
            </label>` : ""}
            <label style="display:flex;align-items:center;gap:8px;margin:0;cursor:pointer">
              <input type="radio" name="dec_choice" value="recount" ${chosenDec === "recount" ? "checked" : ""} style="width:auto;margin:0">
              <span><b>Yêu cầu đếm kiểm tra lại (Recount)</b> — Giữ khóa ô kệ để nhân sự ca sau / chéo đếm đối chứng lại${c.status === "open" && !pv.tol_ok && pv.variance !== 0 ? ` <span class="tag warn">Hệ thống khuyến nghị</span>` : ""}</span>
            </label>
            ${pv.variance !== 0 ? `<label style="display:flex;align-items:center;gap:8px;margin:0;cursor:pointer">
              <input type="radio" name="dec_choice" value="submit_approve" ${chosenDec === "submit_approve" ? "checked" : ""} style="width:auto;margin:0">
              <span><b>Chốt kết luận RCA &amp; Trình Quản lý kho phê duyệt điều chỉnh tồn (${pv.variance > 0 ? "+" : ""}${pv.variance} thùng)</b></span>
            </label>` : ""}
          </div>
        </div>

        <div class="acts">
          <button type="button" class="btn ghost" onclick="closeModal()">Hủy</button>
          <button class="btn ok">Xác nhận kết luận &amp; Quyết định của Nhóm 2</button>
        </div>
      </form>`);

    document.querySelector("#modal .box").classList.add("xwide");

    document.getElementById("cntRcaSelect").onchange = (e) => {
      if (e.target.value !== "__custom__") {
        chosenRca = e.target.value;
        document.getElementById("cntRcaText").value = chosenRca;
      } else {
        document.getElementById("cntRcaText").focus();
      }
    };
    document.getElementById("btnRecalcRca").onclick = () => {
      qVal = Math.max(0, parseInt(document.getElementById("cntPhyIn").value, 10) || 0);
      customNote = document.getElementById("cntNoteText").value;
      chosenRca = "";
      chosenDec = "";
      refreshPreview();
    };
    document.getElementById("cntPhyIn").onchange = () => document.getElementById("btnRecalcRca").click();

    document.getElementById("cntDecForm").onsubmit = async (e) => {
      e.preventDefault();
      const finalQ = Math.max(0, parseInt(document.getElementById("cntPhyIn").value, 10) || 0);
      const rcaTxt = document.getElementById("cntRcaText").value.trim();
      const noteTxt = document.getElementById("cntNoteText").value.trim();
      const decEl = document.querySelector('input[name="dec_choice"]:checked');
      const decVal = decEl ? decEl.value : pv.recommended_decision;
      try {
        await api(`/storage/counts/${cid}/submit`, "POST", {
          q_physical: finalQ, decision: decVal, confirmed_rca: rcaTxt, note: noteTxt,
        });
        closeModal();
        toast(decVal === "recount"
          ? `Đã chuyển đợt #${c.id} sang Đếm kiểm tra lại (Recount)`
          : (decVal === "close_match" ? `Đã đóng kiểm kê #${c.id} (khớp tồn) & mở khóa kệ` : `Đã chốt RCA & trình Quản lý kho phê duyệt điều chỉnh`));
        window.route();
      } catch (err) { toast(err.message, false); }
    };
  };

  await refreshPreview();
}

// CV5: Hộp thoại Ra quyết định xử lý Hàng chậm bán (SLOB) / Cận hạn / Hết hạn & Lập Phiếu Hủy Hàng (Mẫu số 03 - HH)
function openSlobDecisionModal(batchId = null, productId = null, defAct = "") {
  const b = batchId ? (inv?.batches || []).find((x) => x.id === batchId) : null;
  const pid = b ? b.product_id : productId;
  const p = (prods || []).find((x) => x.id === pid);
  const expItem = batchId ? (intel?.slob?.expiry_risks || []).find((x) => x.batch_id === batchId) : null;
  if (!p) return toast("Không tìm thấy thông tin hàng hóa", false);

  const isExpired = expItem ? expItem.left_days < 0 : (b ? b.exp < (inv?.today || today()) : false);
  let curAct = defAct || (b ? (isExpired ? "dispose" : "promo_push") : "promo_push");
  const zStat = b && b.zone ? (intel?.capacity?.zones || []).find((z) => z.code === b.zone) : null;
  const frontBins = (zStat?.free_bins_list || []).filter((x) => x.level === 1);

  const renderModal = () => {
    const avLot = b ? Math.max(0, b.qty - b.reserved) : (p.stock || 20);
    openModal(`<div class="head card-head" style="margin-bottom:8px">
        <h2>Ra quyết định xử lý Hàng chậm bán / Cận hạn (CV5) — ${esc(p.sku)}</h2>
        <span class="tag info">Quyết định của Nhóm 2</span>
      </div>
      <div class="pnk-specs">
        <div><small>Mặt hàng</small><b>${esc(p.sku)}</b><small>${esc(p.name)}</small></div>
        <div><small>Lô áp dụng</small><b>${b ? esc(b.batch_no) : "Toàn mã SKU"}</b><small>${b ? `Vị trí ${b.zone || "?"}-${b.bin ? String(b.bin).padStart(2, "0") : "?"}` : STORE[p.storage]}</small></div>
        <div><small>Số lượng khả dụng</small><b>${num(avLot)} ${esc(p.unit || "thùng")}</b><small>Đơn giá vốn: ${num(p.price)} đ</small></div>
        <div><small>Tình trạng hạn dùng</small><b>${b ? dmy(b.exp) : "Theo SKU"}</b><small>${expItem ? (expItem.left_days < 0 ? `Đã quá hạn ${-expItem.left_days} ngày` : `Còn ${expItem.left_days} ngày · cần ${expItem.sellout_days}d bán`) : "Rà soát SLOB"}</small></div>
      </div>

      <div class="tabs" style="margin-bottom:12px">
        <button type="button" class="${curAct === "promo_push" ? "on" : ""}" id="tabSlobPromo">1. Đẩy xả FEFO / Khuyến mãi</button>
        ${b ? `<button type="button" class="${curAct === "dispose" ? "on" : ""}" id="tabSlobDispose">2. Lập Phiếu Hủy Hàng (Mẫu 03 - HH)</button>` : ""}
        ${b && b.zone ? `<button type="button" class="${curAct === "re_slot_front" ? "on" : ""}" id="tabSlobFront">3. Dời ra kệ mặt trước Tầng 1</button>` : ""}
      </div>

      <form id="slobDecForm">
        ${curAct === "dispose" ? `
          <div class="callout bad" style="margin-bottom:12px">
            <b>Quy trình kiểm soát Phiếu Hủy Hàng (Mẫu số 03 - HH):</b> Lô hàng sẽ được chuyển ngay sang <b>Cách ly QC (Quarantine)</b> để chặn xuất nhầm và sinh <b>Phiếu Hủy Hàng</b> trình Quản lý kho phê duyệt trừ tồn chính thức.
          </div>
          <div class="form-grid">
            <label>Số lượng đề nghị hủy (${esc(p.unit || "thùng")}, tối đa ${num(avLot)})
              <input name="qty" type="number" min="1" max="${Math.max(1, avLot)}" value="${Math.max(1, avLot)}" required>
            </label>
            <label>Nguyên nhân hủy (trên Mẫu 03 - HH)
              <select name="cause_tags">
                <option value="Hết hạn sử dụng" ${isExpired ? "selected" : ""}>☑ Hết hạn sử dụng</option>
                <option value="Hư hỏng / Bể vỡ">☑ Hư hỏng / Bể vỡ bao bì</option>
                <option value="Hết hạn sử dụng, Hư hỏng / Bể vỡ">☑ Hết hạn sử dụng &amp; Hư hỏng / Bể vỡ</option>
                <option value="Lỗi sản xuất / Biến chất bảo quản">☑ Lỗi sản xuất / Biến chất bảo quản</option>
              </select>
            </label>
            <label class="full">Phương thức tiêu hủy đề xuất
              <input name="method" value="Bàn giao đơn vị xử lý rác thải công nghiệp &amp; thực phẩm theo quy định môi trường" required>
            </label>
            <label class="full">Diễn giải lý do chi tiết trên Phiếu Hủy Hàng
              <input name="reason" value="${isExpired ? `Hàng quá hạn lưu hành FEFO (${dmy(b.exp)}), không đủ tiêu chuẩn xuất bán` : "Hàng hư hỏng/cận hạn không còn khả năng tiêu thụ an toàn"}" required>
            </label>
          </div>` : (curAct === "re_slot_front" ? `
          <div class="form-grid">
            <label>Chọn ô kệ trống Tầng 1 mặt trước tại khu ${esc(b.zone)}
              ${frontBins.length
                ? `<select name="to_bin">${frontBins.map((fb) => `<option value="${fb.bin}">${esc(fb.loc)} — ${esc(fb.spot)}</option>`).join("")}</select>`
                : `<input name="to_bin" type="number" min="1" placeholder="Nhập số ô đích..." required>`}
            </label>
            <label>Khu đích<input name="to_zone" value="${esc(b.zone)}" readonly></label>
            <label class="full">Lý do điều chuyển ưu tiên FEFO của Nhóm 2
              <input name="reason" value="Dời lô cận hạn xuống Tầng 1 mặt trước để bộ phận Soạn hàng lấy xuất trước" required>
            </label>
          </div>` : `
          <div class="form-grid">
            <label>Số lượng chốt phương án đẩy xả (${esc(p.unit || "thùng")})
              <input name="qty" type="number" min="1" value="${Math.max(1, avLot)}" required>
            </label>
            <label>Mức chiết khấu khuyến mãi đề xuất (%)
              <input name="discount_pct" type="number" min="0" max="80" value="25" required>
            </label>
            <label class="full">Kênh tiêu thụ mục tiêu phù hợp chuẩn % HSD
              <select name="target_channel">
                <option value="Kênh tạp hóa (chuẩn ≥40% HSD)">Ưu tiên Kênh Tạp hóa nhỏ (chấp nhận ≥ 40% vòng đời HSD)</option>
                <option value="Đại lý / Nhà hàng HORECA (≥50% HSD)">Đẩy kênh Đại lý / Nhà hàng HORECA (≥ 50% vòng đời HSD)</option>
                <option value="Chương trình khuyến mãi xả tồn nội bộ / Combo">Đề xuất Kinh doanh mở gói Combo / Xả tồn nhanh</option>
              </select>
            </label>
            <label class="full">Nội dung chỉ đạo phối hợp gửi Bộ phận Soạn hàng, Xuất kho &amp; Kinh doanh
              <input name="reason" value="Ưu tiên phân bổ xuất FEFO trước khi chạm ngưỡng hết hạn, tối ưu giá trị thu hồi ròng" required>
            </label>
          </div>`)}
        <div class="acts">
          <button type="button" class="btn ghost" onclick="closeModal()">Hủy</button>
          <button class="btn ${curAct === "dispose" ? "red" : "ok"}">${curAct === "dispose" ? "Lập Phiếu Hủy Hàng (Mẫu 03 - HH)" : "Xác nhận quyết định của Nhóm 2"}</button>
        </div>
      </form>`);

    document.querySelector("#modal .box").classList.add("xwide");
    document.getElementById("tabSlobPromo").onclick = () => { curAct = "promo_push"; renderModal(); };
    if (document.getElementById("tabSlobDispose")) document.getElementById("tabSlobDispose").onclick = () => { curAct = "dispose"; renderModal(); };
    if (document.getElementById("tabSlobFront")) document.getElementById("tabSlobFront").onclick = () => { curAct = "re_slot_front"; renderModal(); };

    document.getElementById("slobDecForm").onsubmit = async (e) => {
      e.preventDefault();
      const v = Object.fromEntries(new FormData(e.target));
      try {
        const res = await api("/storage/slob-decisions", "POST", {
          ...v, action_type: curAct, batch_id: b ? b.id : null, product_id: pid,
        });
        closeModal();
        toast(`Đã ghi nhận quyết định ${res.disp_no}`);
        await window.route();
        if (curAct === "dispose") openDisposalPreview(res.id);
      } catch (err) { toast(err.message, false); }
    };
  };

  renderModal();
}

// Lập Phiếu Hủy Hàng gộp nhiều lô / nhiều mặt hàng trên cùng 1 chứng từ (chuẩn PDF Mẫu số: 03 - HH)
function openBatchDisposalModal() {
  const allLots = (inv?.batches || []).filter((b) => (b.qty - b.reserved) > 0 && !b.locked);
  if (!allLots.length) return toast("Hiện không có lô hàng khả dụng nào để lập phiếu hủy", false);
  const expRisks = new Set((intel?.slob?.expiry_risks || []).map((x) => x.batch_id));
  const candidates = allLots.filter((b) => b.exp < (inv?.today || today()) || b.q_status !== "ok" || expRisks.has(b.id));
  const initList = (candidates.length ? candidates : allLots.slice(0, 3)).slice(0, 5);

  let lines = initList.map((b) => ({
    checked: true,
    batch_id: b.id,
    qty: Math.min(b.qty - b.reserved, b.exp < (inv?.today || today()) ? (b.qty - b.reserved) : 2),
  }));
  let hdr = {
    c_exp: true,
    c_dmg: true,
    c_prod: false,
    method: "Bàn giao đơn vị xử lý rác thải công nghiệp & thực phẩm theo quy định môi trường",
    reason: "Hàng cận date quá ngưỡng cảnh báo FEFO đã hết hạn lưu hành và bao bì móp méo khi xếp dỡ",
  };

  const lotById = Object.fromEntries(allLots.map((b) => [b.id, b]));
  const draw = () => {
    const usedIds = new Set(lines.map((l) => l.batch_id));
    const addable = allLots.filter((b) => !usedIds.has(b.id));
    const trs = lines.map((ln, idx) => {
      const b = lotById[ln.batch_id] || {};
      const av = Math.max(1, (b.qty || 1) - (b.reserved || 0));
      const amt = (ln.checked ? ln.qty : 0) * (Number(b.price) || 0);
      return `<tr style="${ln.checked ? "" : "opacity:.55"}">
        <td class="c"><input type="checkbox" data-bd-chk="${idx}" ${ln.checked ? "checked" : ""}></td>
        <td><b>${esc(b.sku)}</b> — ${esc(b.name)}<small>Lô: <b>${esc(b.batch_no)}</b> · HSD ${dmy(b.exp)} · Vị trí ${esc(b.zone || "Khu cách ly")}${b.bin ? "-" + String(b.bin).padStart(2, "0") : ""}</small></td>
        <td class="c">${esc(b.unit || "thùng")}</td>
        <td class="c">${num(av)}</td>
        <td style="width:100px"><input type="number" min="1" max="${av}" data-bd-qty="${idx}" value="${ln.qty}" required></td>
        <td class="r">${num(b.price || 0)}</td>
        <td class="r"><b data-bd-amt="${idx}">${num(amt)}</b></td>
      </tr>`;
    }).join("");
    const totAmt = lines.reduce((s, ln) => s + (ln.checked ? ln.qty : 0) * (Number(lotById[ln.batch_id]?.price) || 0), 0);
    const activeCnt = lines.filter((l) => l.checked && l.qty > 0).length;

    openModal(`<div class="head card-head" style="margin-bottom:6px">
        <h2>Lập Phiếu Hủy Hàng gộp nhiều mặt hàng / lô (Mẫu số: 03 - HH)</h2>
        <span class="tag bad">Nợ: 632 / Có: 1561 · Kiểm soát xuất hủy</span>
      </div>
      <form id="batchDispForm">
        <div class="form-grid">
          <div class="full">
            <span style="display:block;font-size:.8125rem;font-weight:600;margin-bottom:6px">Nguyên nhân hủy (trên Mẫu số: 03 - HH)</span>
            <div class="tools" style="gap:16px">
              <label style="flex-direction:row;align-items:center;gap:6px;margin:0"><input type="checkbox" id="bdExp" ${hdr.c_exp ? "checked" : ""} style="width:auto;min-height:auto"> Hết hạn sử dụng</label>
              <label style="flex-direction:row;align-items:center;gap:6px;margin:0"><input type="checkbox" id="bdDmg" ${hdr.c_dmg ? "checked" : ""} style="width:auto;min-height:auto"> Hư hỏng / Bể vỡ</label>
              <label style="flex-direction:row;align-items:center;gap:6px;margin:0"><input type="checkbox" id="bdProd" ${hdr.c_prod ? "checked" : ""} style="width:auto;min-height:auto"> Lỗi sản xuất</label>
            </div>
          </div>
          <label class="full">Phương thức tiêu hủy
            <input id="bdMethod" value="${esc(hdr.method)}" required>
          </label>
          <label class="full">Diễn giải lý do chi tiết
            <input id="bdReason" value="${esc(hdr.reason)}" required>
          </label>
        </div>

        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin:6px 0">
          <b>Danh mục lô hàng đề nghị xuất hủy (${activeCnt} dòng chọn)</b>
          ${addable.length ? `<div class="tools">
            <select id="bdAddSel" style="min-height:32px;padding:4px 8px;max-width:300px">
              ${addable.map((b) => `<option value="${b.id}">${esc(b.sku)} · Lô ${esc(b.batch_no)} (KD ${b.qty - b.reserved})</option>`).join("")}
            </select>
            <button type="button" class="btn sm ghost" id="btnAddDispLot">+ Thêm lô vào phiếu</button>
          </div>` : ""}
        </div>

        <div class="scroll">
          <table class="pnk-tbl">
            <thead>
              <tr>
                <th style="width:36px">Chọn</th><th>Tên, nhãn hiệu, quy cách &amp; Số lô</th><th style="width:60px">ĐVT</th>
                <th style="width:74px">Tồn KD</th><th style="width:100px">Đề nghị hủy</th><th style="width:92px">Đơn giá</th><th style="width:110px">Thành tiền</th>
              </tr>
            </thead>
            <tbody>${trs}</tbody>
          </table>
        </div>
        <div class="pnk-foot" id="bdLiveSum" style="padding:8px 12px;background:var(--bg);border:1px solid var(--line);border-radius:var(--r-xs)">
          Tổng giá trị hàng hủy: <b>${num(totAmt)} VNĐ</b> (<i>${esc(tienBangChu(totAmt).replace(/\.$/, "./."))}</i>)
        </div>
        <div class="acts" style="margin-top:12px">
          <button type="button" class="btn ghost" onclick="closeModal()">Hủy</button>
          <button class="btn red">${can("inv.approve") ? "Lập & Phê duyệt Phiếu Hủy Hàng (Mẫu 03 - HH)" : "Lập Phiếu Hủy Hàng (03 - HH) trình Quản lý duyệt"}</button>
        </div>
      </form>`);
    document.querySelector("#modal .box").classList.add("xwide");

    const sync = () => {
      hdr.c_exp = !!document.getElementById("bdExp")?.checked;
      hdr.c_dmg = !!document.getElementById("bdDmg")?.checked;
      hdr.c_prod = !!document.getElementById("bdProd")?.checked;
      hdr.method = document.getElementById("bdMethod")?.value ?? hdr.method;
      hdr.reason = document.getElementById("bdReason")?.value ?? hdr.reason;
      lines.forEach((ln, idx) => {
        const cEl = document.querySelector(`[data-bd-chk="${idx}"]`);
        const qEl = document.querySelector(`[data-bd-qty="${idx}"]`);
        if (cEl) ln.checked = cEl.checked;
        if (qEl) ln.qty = Math.max(1, parseInt(qEl.value, 10) || 1);
        const aEl = document.querySelector(`[data-bd-amt="${idx}"]`);
        if (aEl) aEl.textContent = num((ln.checked ? ln.qty : 0) * (Number(lotById[ln.batch_id]?.price) || 0));
      });
      const tot = lines.reduce((s, ln) => s + (ln.checked ? ln.qty : 0) * (Number(lotById[ln.batch_id]?.price) || 0), 0);
      const sumEl = document.getElementById("bdLiveSum");
      if (sumEl) sumEl.innerHTML = `Tổng giá trị hàng hủy: <b>${num(tot)} VNĐ</b> (<i>${esc(tienBangChu(tot).replace(/\.$/, "./."))}</i>)`;
    };

    document.querySelectorAll("[data-bd-chk]").forEach((el) => { el.onchange = () => { sync(); draw(); }; });
    document.querySelectorAll("[data-bd-qty]").forEach((el) => { el.oninput = sync; });
    const addBtn = document.getElementById("btnAddDispLot");
    if (addBtn) {
      addBtn.onclick = () => {
        sync();
        const bid = parseInt(document.getElementById("bdAddSel").value, 10);
        if (lotById[bid]) { lines.push({ checked: true, batch_id: bid, qty: 1 }); draw(); }
      };
    }
    document.getElementById("batchDispForm").onsubmit = async (e) => {
      e.preventDefault();
      sync();
      const chosen = lines.filter((l) => l.checked && l.qty > 0).map((l) => ({ batch_id: l.batch_id, qty: l.qty }));
      if (!chosen.length) return toast("Cần chọn ít nhất 1 lô hàng để hủy", false);
      const tags = [hdr.c_exp ? "Hết hạn sử dụng" : "", hdr.c_dmg ? "Hư hỏng / Bể vỡ" : "", hdr.c_prod ? "Lỗi sản xuất" : ""].filter(Boolean).join(", ") || "Hết hạn sử dụng";
      try {
        const res = await api("/storage/slob-decisions", "POST", {
          action_type: "dispose", items: chosen, cause_tags: tags, method: hdr.method, reason: hdr.reason,
        });
        closeModal();
        toast(`Đã lập Phiếu Hủy Hàng ${res.disp_no}`);
        await window.route();
        openDisposalPreview(res.id);
      } catch (err) { toast(err.message, false); }
    };
  };
  draw();
}

// Xem trước & Duyệt Mẫu số 03 - HH: PHIẾU HỦY HÀNG (chuẩn biểu mẫu StockOps, hỗ trợ nhiều dòng mặt hàng)
function openDisposalPreview(did) {
  const list = inv?.slob_decisions || [];
  const r = list.find((x) => x.id === did);
  if (!r) return;
  const [stLb, stCls] = SLOB_ST_TAG[r.status] || [r.status, ""];
  const dateIso = String(r.created_at || today()).slice(0, 10);
  const mmYyyy = `${dateIso.slice(5, 7)}/${dateIso.slice(0, 4)}`;
  const causes = String(r.cause_tags || "");
  const cExp = causes.includes("Hết hạn");
  const cDmg = causes.includes("Hư hỏng") || causes.includes("Bể vỡ");
  const cProd = causes.includes("Lỗi sản xuất") || causes.includes("Biến chất");
  const items = r.items && r.items.length ? r.items : [{
    sku: r.sku, product_name: r.product_name, unit: r.unit || "Thùng", batch_no: r.batch_no,
    qty_propose: r.qty, qty_actual: r.status === "rejected" ? 0 : r.qty, unit_price: r.unit_price, line_total: r.total_amount,
  }];
  const words = tienBangChu(r.total_amount).replace(/\.$/, "./.");
  const trs = items.map((it, idx) => {
    const uCap = (it.unit || "Thùng").charAt(0).toUpperCase() + (it.unit || "thùng").slice(1);
    const actQ = r.status === "rejected" ? 0 : (r.status === "approved" ? (it.qty_actual || it.qty_propose) : it.qty_propose);
    const lineAmt = it.qty_propose * (it.unit_price || 0);
    return `<tr>
      <td class="c">${idx + 1}</td>
      <td><b>${esc(it.product_name)}</b>${it.batch_no ? ` <small style="color:var(--muted)">(Lô: ${esc(it.batch_no)})</small>` : ""}</td>
      <td class="c">${esc(it.sku)}</td>
      <td class="c">${esc(uCap)}</td>
      <td class="c">${num(it.qty_propose)}</td>
      <td class="c"><b>${num(actQ)}</b></td>
      <td class="r">${num(it.unit_price)}</td>
      <td class="r"><b>${num(lineAmt)}</b></td>
    </tr>`;
  }).join("");

  const approveBtns = r.status === "pending" && can("inv.approve")
    ? `<button type="button" class="btn ghost" id="btnDispReject">✕ Từ chối hủy</button>
       <button type="button" class="btn red" id="btnDispApprove">✓ Phê duyệt &amp; Trừ tồn xuất hủy</button>`
    : "";

  openModal(`<div class="head card-head" style="margin-bottom:6px">
      <h2>Phiếu Hủy Hàng ${esc(r.disp_no)} <span class="tag ${stCls}">${stLb}</span></h2>
      <button type="button" class="btn sm" id="btnPrintDispTop">${icon("download")} In / Xuất PDF Phiếu Hủy Hàng (03-HH)</button>
    </div>
    <section class="pnk" aria-label="Mẫu số 03 - HH Phiếu Hủy Hàng">
      <div class="pnk-top">
        <div><b>Đơn vị:</b> Hệ thống Kho Thông Minh StockOps<br><b>Bộ phận:</b> Kiểm soát Chất lượng &amp; Tồn kho</div>
        <div class="r"><b>Mẫu số: 03 - HH</b><br><i>(Chứng từ nội bộ kiểm soát<br>hàng hóa hư hỏng, hết hạn, xuất hủy)</i></div>
      </div>
      <div class="pnk-title">
        <h3>PHIẾU HỦY HÀNG</h3>
        <small><i>${esc(ngayThangNam(dateIso))}</i> — Số: <b>${esc(r.disp_no)}</b> · Nợ: 632 / Có: 1561</small>
      </div>
      <div class="pnk-meta">
        <div>- <b>Nguyên nhân hủy:</b> &nbsp; ${cExp ? "☑" : "☐"} Hết hạn sử dụng &nbsp;&nbsp; ${cDmg ? "☑" : "☐"} Hư hỏng / Bể vỡ &nbsp;&nbsp; ${cProd ? "☑" : "☐"} Lỗi sản xuất &nbsp;&nbsp; ☐ Khác: ...........................</div>
        <div>- <b>Bộ phận đề nghị hủy:</b> Bộ phận Kiểm soát Chất lượng (QA/QC) - <b>Người phụ trách:</b> ${esc(r.created_name)}</div>
        <div>- <b>Xuất hủy tại kho:</b> Kho Tổng StockOps (${esc(r.loc || "Khu cách ly hàng lỗi")} - Khu cách ly hàng lỗi) - <b>Địa điểm:</b> KCN Sóng Thần 1, Bình Dương</div>
        <div>- <b>Phương thức tiêu hủy:</b> ${esc(r.method || "")}</div>
        <div>- <b>Diễn giải lý do chi tiết:</b> ${esc(r.reason || "")}</div>
      </div>
      <div class="scroll">
        <table class="pnk-tbl">
          <thead>
            <tr>
              <th style="width:40px" rowspan="2">STT</th>
              <th rowspan="2">Tên, nhãn hiệu, quy cách, phẩm chất<br>vật tư, dụng cụ, sản phẩm, hàng hóa</th>
              <th style="width:85px" rowspan="2">Mã số</th>
              <th style="width:65px" rowspan="2">Đơn vị<br>tính</th>
              <th colspan="2">Số lượng</th>
              <th style="width:95px" rowspan="2">Đơn giá<br>(VNĐ)</th>
              <th style="width:115px" rowspan="2">Thành tiền<br>(VNĐ)</th>
            </tr>
            <tr><th style="width:76px">Đề nghị hủy</th><th style="width:76px">Thực hủy</th></tr>
            <tr class="sub-hd"><th>A</th><th>B</th><th>C</th><th>D</th><th>1</th><th>2</th><th>3</th><th>4</th></tr>
          </thead>
          <tbody>
            ${trs}
            <tr>
              <td></td><td class="c"><b>Cộng</b></td><td class="c"><b>x</b></td><td class="c"><b>x</b></td>
              <td class="c"><b>x</b></td><td class="c"><b>x</b></td>
              <td class="c"><b>x</b></td><td class="r"><b>${num(r.total_amount)}</b></td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="pnk-foot">
        <div>- <b>Tổng giá trị hàng hủy (viết bằng chữ):</b> <i>${esc(words)}</i></div>
        <div>- <b>Biên bản kiểm kê / Hình ảnh đính kèm:</b> 01 Biên bản kiểm kê hàng hết hạn số BBKK-${mmYyyy} &amp; ảnh chụp thực tế</div>
      </div>
      <div class="pnk-sigs" style="grid-template-columns:repeat(5,1fr)">
        <div><b>Người lập phiếu</b><small>(Ký, họ tên)</small><b>${esc(r.created_name)}</b></div>
        <div><b>Trưởng bộ phận đề nghị hủy</b><small>(Ký, họ tên)</small><b>Huỳnh Gia Hân</b></div>
        <div><b>Thủ kho</b><small>(Ký, họ tên)</small><b>Trần Quốc Bảo</b></div>
        <div><b>Kế toán trưởng</b><small>(Ký, họ tên)</small><b>Lê Thị Minh Châu</b></div>
        <div><b>Giám đốc phê duyệt</b><small>(Ký, họ tên)</small><b>${esc(r.approved_name || "Võ Hoàng Nam")}</b></div>
      </div>
    </section>
    <div class="acts">
      <button type="button" class="btn ghost" onclick="closeModal()">Đóng</button>
      ${approveBtns}
      <button type="button" class="btn" id="btnPrintDispBot">In Phiếu Hủy Hàng (Mẫu 03 - HH)</button>
    </div>`);

  document.querySelector("#modal .box").classList.add("xwide");
  document.getElementById("btnPrintDispTop").onclick = () => printDisposalSlip(r.id);
  document.getElementById("btnPrintDispBot").onclick = () => printDisposalSlip(r.id);

  const doAct = async (act) => {
    try {
      await api(`/storage/slob-decisions/${r.id}/approve`, "POST", { action: act });
      closeModal();
      toast(act === "approve" ? `Đã phê duyệt & xuất hủy ${r.disp_no}` : `Đã từ chối ${r.disp_no}`);
      await window.route();
      if (act === "approve") openDisposalPreview(r.id);
    } catch (err) { toast(err.message, false); }
  };
  if (document.getElementById("btnDispApprove")) document.getElementById("btnDispApprove").onclick = () => doAct("approve");
  if (document.getElementById("btnDispReject")) document.getElementById("btnDispReject").onclick = () => doAct("reject");
}

// Mở cửa sổ in chuẩn A4 cho Mẫu số: 03 - HH (PHIẾU HỦY HÀNG, hỗ trợ nhiều dòng mặt hàng)
function printDisposalSlip(did) {
  const r = (inv?.slob_decisions || []).find((x) => x.id === did);
  if (!r) return;
  const dateIso = String(r.created_at || today()).slice(0, 10);
  const mmYyyy = `${dateIso.slice(5, 7)}/${dateIso.slice(0, 4)}`;
  const causes = String(r.cause_tags || "");
  const cExp = causes.includes("Hết hạn");
  const cDmg = causes.includes("Hư hỏng") || causes.includes("Bể vỡ");
  const cProd = causes.includes("Lỗi sản xuất") || causes.includes("Biến chất");
  const items = r.items && r.items.length ? r.items : [{
    sku: r.sku, product_name: r.product_name, unit: r.unit || "Thùng", batch_no: r.batch_no,
    qty_propose: r.qty, qty_actual: r.status === "rejected" ? 0 : r.qty, unit_price: r.unit_price, line_total: r.total_amount,
  }];
  const words = tienBangChu(r.total_amount).replace(/\.$/, "./.");
  const trs = items.map((it, idx) => {
    const uCap = (it.unit || "Thùng").charAt(0).toUpperCase() + (it.unit || "thùng").slice(1);
    const actQ = r.status === "rejected" ? 0 : (r.status === "approved" ? (it.qty_actual || it.qty_propose) : it.qty_propose);
    const lineAmt = it.qty_propose * (it.unit_price || 0);
    return `<tr>
      <td class="c">${idx + 1}</td>
      <td>${esc(it.product_name)}</td>
      <td class="c">${esc(it.sku)}</td>
      <td class="c">${esc(uCap)}</td>
      <td class="c">${num(it.qty_propose)}</td>
      <td class="c">${num(actQ)}</td>
      <td class="r">${num(it.unit_price)}</td>
      <td class="r">${num(lineAmt)}</td>
    </tr>`;
  }).join("");

  const w = window.open("", "_blank", "width=940,height=820");
  if (!w) return toast("Trình duyệt đang chặn cửa sổ in — hãy cho phép popup", false);
  w.document.write(`<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><title>Phiếu hủy hàng ${esc(r.disp_no)}</title>
    <style>body{font-family:"Times New Roman",Times,serif;padding:28px 36px;color:#111;line-height:1.5;font-size:14px}
    .hdr{display:flex;justify-content:space-between;align-items:flex-start}
    .hdr-r{text-align:center}
    .ttl{text-align:center;margin:14px 0 12px;position:relative}
    .ttl h1{margin:0;font-size:21px;letter-spacing:.4px}
    .acct{position:absolute;right:24px;top:4px;text-align:left;font-size:13.5px}
    .meta p{margin:4px 0}
    table{width:100%;border-collapse:collapse;margin:12px 0;font-size:13.5px}
    th,td{border:1px solid #222;padding:6px 8px;vertical-align:middle}
    th{text-align:center;font-weight:700}
    .c{text-align:center}.r{text-align:right}
    .sigs{display:grid;grid-template-columns:repeat(5,1fr);gap:12px;margin-top:24px;text-align:center}
    .sig-space{height:72px}
    @media print{.noprint{display:none}}</style></head><body>
    <div style="text-align:right;margin-bottom:8px" class="noprint">
      <button onclick="window.print()" style="padding:6px 14px;cursor:pointer;font-family:sans-serif">In / Lưu PDF Phiếu Hủy Hàng (Mẫu 03 - HH)</button>
    </div>
    <div class="hdr">
      <div><b>Đơn vị:</b> Hệ thống Kho Thông Minh StockOps<br><b>Bộ phận:</b> Kiểm soát Chất lượng &amp; Tồn kho</div>
      <div class="hdr-r"><b>Mẫu số: 03 - HH</b><br><i>(Chứng từ nội bộ kiểm soát<br>hàng hóa hư hỏng, hết hạn, xuất hủy)</i></div>
    </div>
    <div class="ttl">
      <h1>PHIẾU HỦY HÀNG</h1>
      <div><i>${esc(ngayThangNam(dateIso))}</i></div>
      <div><b>Số: ${esc(r.disp_no)}</b></div>
      <div class="acct">Nợ: 632<br>Có: 1561</div>
    </div>
    <div class="meta">
      <p>- Nguyên nhân hủy: &nbsp; ${cExp ? "☑" : "☐"} Hết hạn sử dụng &nbsp;&nbsp;&nbsp; ${cDmg ? "☑" : "☐"} Hư hỏng / Bể vỡ &nbsp;&nbsp;&nbsp; ${cProd ? "☑" : "☐"} Lỗi sản xuất &nbsp;&nbsp;&nbsp; ☐ Khác: ...........................</p>
      <p>- Bộ phận đề nghị hủy: Bộ phận Kiểm soát Chất lượng (QA/QC) - Người phụ trách: ${esc(r.created_name)}</p>
      <p>- Xuất hủy tại kho: Kho Tổng StockOps (${esc(r.loc || "Khu cách ly hàng lỗi")} - Khu cách ly hàng lỗi) - Địa điểm: KCN Sóng Thần 1, Bình Dương</p>
      <p>- Phương thức tiêu hủy: ${esc(r.method || "")}</p>
      <p>- Diễn giải lý do chi tiết: ${esc(r.reason || "")}</p>
    </div>
    <table>
      <thead>
        <tr>
          <th rowspan="2" style="width:40px">STT</th>
          <th rowspan="2">Tên, nhãn hiệu, quy cách, phẩm chất<br>vật tư, dụng cụ, sản phẩm, hàng hóa</th>
          <th rowspan="2" style="width:85px">Mã số</th>
          <th rowspan="2" style="width:65px">Đơn vị<br>tính</th>
          <th colspan="2">Số lượng</th>
          <th rowspan="2" style="width:95px">Đơn giá<br>(VNĐ)</th>
          <th rowspan="2" style="width:115px">Thành tiền<br>(VNĐ)</th>
        </tr>
        <tr><th style="width:76px">Đề nghị<br>hủy</th><th style="width:76px">Thực hủy</th></tr>
        <tr><th>A</th><th>B</th><th>C</th><th>D</th><th>1</th><th>2</th><th>3</th><th>4</th></tr>
      </thead>
      <tbody>
        ${trs}
        <tr>
          <td></td><td class="c"><b>Cộng</b></td><td class="c"><b>x</b></td><td class="c"><b>x</b></td>
          <td class="c"><b>x</b></td><td class="c"><b>x</b></td>
          <td class="c"><b>x</b></td><td class="r"><b>${num(r.total_amount)}</b></td>
        </tr>
      </tbody>
    </table>
    <div class="meta">
      <p>- Tổng giá trị hàng hủy (viết bằng chữ): <b><i>${esc(words)}</i></b></p>
      <p>- Biên bản kiểm kê / Hình ảnh đính kèm: 01 Biên bản kiểm kê hàng hết hạn số BBKK-${mmYyyy} &amp; ảnh chụp thực tế</p>
    </div>
    <div style="text-align:right;margin-top:8px"><i>${esc(ngayThangNam(dateIso))}</i></div>
    <div class="sigs">
      <div><b>Người lập phiếu</b><br><i>(Ký, họ tên)</i><div class="sig-space"></div><b>${esc(r.created_name)}</b></div>
      <div><b>Trưởng bộ phận<br>đề nghị hủy</b><br><i>(Ký, họ tên)</i><div class="sig-space"></div><b>Huỳnh Gia Hân</b></div>
      <div><b>Thủ kho</b><br><i>(Ký, họ tên)</i><div class="sig-space"></div><b>Trần Quốc Bảo</b></div>
      <div><b>Kế toán trưởng</b><br><i>(Ký, họ tên)</i><div class="sig-space"></div><b>Lê Thị Minh Châu</b></div>
      <div><b>Giám đốc phê duyệt</b><br><i>(Ký, họ tên)</i><div class="sig-space"></div><b>${esc(r.approved_name || "Võ Hoàng Nam")}</b></div>
    </div></body></html>`);
  w.document.close();
}

// Lập Phiếu Yêu cầu Đặt hàng (Mẫu số 05 - YCMH) chuyển giao cho Bộ phận Mua hàng (Kho không tự lên đơn PO).
// singlePid != null: mở cho 1 mã cụ thể; singlePid == null: gộp tất cả mã đang chạm ROP / dưới SS.
function openPurchaseReqModal(singlePid = null, singleQty = null) {
  const demList = intel?.demand || [];
  const prodMap = Object.fromEntries((prods || []).map((p) => [p.id, p]));
  const demMap = Object.fromEntries(demList.map((d) => [d.product_id, d]));
  const d2 = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);

  let draftRows = [];
  if (singlePid != null) {
    const p = prodMap[singlePid];
    const dm = demMap[singlePid] || {};
    if (!p) return toast("Không tìm thấy sản phẩm", false);
    draftRows = [{
      checked: true,
      product_id: singlePid,
      qty: singleQty || dm.rec_qty || Math.max(20, p.safety || 50),
      item_note: dm.alert_lbl ? `${dm.alert_lbl} (Tồn ${dm.av ?? 0} / ROP ${dm.rop ?? p.safety})` : "Bổ sung định mức tồn kho",
    }];
  } else {
    const recItems = demList.filter((d) => d.rec_qty > 0);
    draftRows = recItems.map((d) => ({
      checked: true,
      product_id: d.product_id,
      qty: d.rec_qty,
      item_note: `${d.alert_lbl} (Tồn ${d.av}, ROP ${d.rop}, Đang về ${d.incoming})`,
    }));
    if (!draftRows.length && prods.length) {
      const p0 = prods[0];
      const dm0 = demMap[p0.id] || {};
      draftRows = [{
        checked: true,
        product_id: p0.id,
        qty: Math.max(20, p0.safety || 50),
        item_note: dm0.alert_lbl || "Đề xuất dự trữ bổ sung kho",
      }];
    }
  }

  let hdrState = {
    needed_date: d2,
    priority: "auto",
    reason: "Bổ sung hàng tồn kho chạm điểm đặt hàng lại (ROP) / dưới tồn an toàn (SS) — chuyển Bộ phận Mua hàng thẩm định NCC & phát hành đơn PO",
    note: "",
  };

  const renderDraft = () => {
    const usedIds = new Set(draftRows.map((r) => r.product_id));
    const addable = prods.filter((p) => !usedIds.has(p.id));

    const bodyRows = draftRows.map((r, idx) => {
      const p = prodMap[r.product_id] || {};
      const dm = demMap[r.product_id] || {};
      const price = Number(p.price) || 0;
      const lineAmt = (r.checked ? Number(r.qty) || 0 : 0) * price;
      return `<tr style="${r.checked ? "" : "opacity:.55"}">
        <td class="c"><input type="checkbox" data-pr-chk="${idx}" ${r.checked ? "checked" : ""}></td>
        <td><b>${esc(p.sku)}</b> — ${esc(p.name)}<small>NCC gợi ý: ${esc(p.supplier || "Bộ phận Mua hàng chọn")} · ĐVT: ${esc(p.unit || "thùng")}</small></td>
        <td class="c">${num(dm.av ?? p.stock ?? 0)}<small>Đang về: +${num(dm.incoming || 0)}</small></td>
        <td class="c">ROP ${num(dm.rop ?? p.safety ?? 0)}<small>SS ${num(p.safety || 0)}</small></td>
        <td style="width:105px"><input type="number" min="1" data-pr-qty="${idx}" value="${r.qty}" ${r.checked ? "required" : ""}></td>
        <td class="r">${num(price)}</td>
        <td class="r"><b data-pr-line="${idx}">${num(lineAmt)}</b></td>
        <td style="width:200px"><input type="text" data-pr-note="${idx}" value="${esc(r.item_note)}" placeholder="Lý do dòng hàng..."></td>
      </tr>`;
    }).join("");

    const calcTotals = () => {
      const active = draftRows.filter((r) => r.checked && (Number(r.qty) || 0) > 0);
      const totQty = active.reduce((s, r) => s + (Number(r.qty) || 0), 0);
      const totAmt = active.reduce((s, r) => s + (Number(r.qty) || 0) * (Number(prodMap[r.product_id]?.price) || 0), 0);
      return { count: active.length, totQty, totAmt };
    };
    const t0 = calcTotals();
    const isMgr = can("po.reorder");

    openModal(`<div class="head card-head" style="margin-bottom:6px">
        <h2>Lập Phiếu Yêu cầu Đặt hàng gửi Bộ phận Mua hàng (Mẫu 05 - YCMH)</h2>
        <span class="tag info">Chứng từ đề xuất từ Kho → Bộ phận Mua hàng</span>
      </div>
      <div class="callout info" style="margin:4px 0 12px">
        <b>Phân định đúng chức năng Kho:</b> Trang web này chỉ quản lý vận hành kho, <b>không tự lên đơn PO cho nhà cung cấp</b>. Phiếu yêu cầu này tổng hợp nhu cầu thiếu thực tế để in/chuyển giao sang <b>Bộ phận Mua hàng</b> thương lượng giá và phát hành đơn PO.
      </div>
      <form id="prForm">
        <div class="form-grid">
          <label>Ngày cần hàng về kho dự kiến
            <input type="date" id="prNeedDate" value="${esc(hdrState.needed_date)}" required>
          </label>
          <label>Mức độ ưu tiên đề xuất
            <select id="prPrio">
              <option value="auto" ${hdrState.priority === "auto" ? "selected" : ""}>Tự động (Khẩn nếu có mã dưới tồn an toàn SS)</option>
              <option value="urgent" ${hdrState.priority === "urgent" ? "selected" : ""}>Khẩn cấp — Ưu tiên Mua hàng xử lý ngay</option>
              <option value="normal" ${hdrState.priority === "normal" ? "selected" : ""}>Bình thường — Bổ sung theo chu kỳ ROP</option>
            </select>
          </label>
          <label class="full">Căn cứ / Lý do đề xuất đặt hàng
            <input id="prReason" value="${esc(hdrState.reason)}" required>
          </label>
          <label class="full">Ghi chú phối hợp gửi Bộ phận Mua hàng (tùy chọn)
            <input id="prNote" value="${esc(hdrState.note)}" placeholder="Vd: Ưu tiên nhà cung cấp giao ca sáng, hạn sử dụng còn tối thiểu ≥ 75%...">
          </label>
        </div>

        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin:4px 0 6px">
          <b>Danh mục mặt hàng đề xuất Bộ phận Mua hàng đặt mua</b>
          ${addable.length ? `<div class="tools">
            <select id="prAddSku" style="min-height:32px;padding:4px 8px;font-size:.8125rem;max-width:280px">
              ${addable.map((p) => `<option value="${p.id}">${esc(p.sku)} — ${esc(p.name)}</option>`).join("")}
            </select>
            <button type="button" class="btn sm ghost" id="btnAddPrLine">+ Thêm mã vào phiếu</button>
          </div>` : ""}
        </div>

        <div class="scroll">
          <table class="pnk-tbl">
            <thead>
              <tr>
                <th style="width:36px">Chọn</th>
                <th>Mã SKU &amp; Tên quy cách hàng hóa</th>
                <th style="width:92px">Tồn KD</th>
                <th style="width:90px">ROP / SS</th>
                <th style="width:105px">SL yêu cầu</th>
                <th style="width:95px">Đơn giá DK</th>
                <th style="width:115px">Thành tiền DK</th>
                <th style="width:200px">Lý do / Cảnh báo</th>
              </tr>
            </thead>
            <tbody>${bodyRows}</tbody>
          </table>
        </div>

        <div class="pnk-foot" id="prLiveSummary" style="padding:8px 12px;background:var(--bg);border:1px solid var(--line);border-radius:var(--r-xs)">
          Đã chọn <b>${t0.count}</b> mặt hàng · Tổng cộng <b>${num(t0.totQty)} thùng</b> · Tổng kinh phí dự kiến: <b>${num(t0.totAmt)} VNĐ</b> (<i>${esc(tienBangChu(t0.totAmt))}</i>)
        </div>

        <div class="acts" style="margin-top:14px">
          <button type="button" class="btn ghost" onclick="closeModal()">Hủy</button>
          <button class="btn ok">${isMgr ? "Lập & Ký duyệt Phiếu Yêu cầu Đặt hàng" : "Lập phiếu & Trình Quản lý kho duyệt"}</button>
        </div>
      </form>`);

    document.querySelector("#modal .box").classList.add("xwide");

    const syncDraftDom = () => {
      hdrState.needed_date = document.getElementById("prNeedDate")?.value || hdrState.needed_date;
      hdrState.priority = document.getElementById("prPrio")?.value || hdrState.priority;
      hdrState.reason = document.getElementById("prReason")?.value ?? hdrState.reason;
      hdrState.note = document.getElementById("prNote")?.value ?? hdrState.note;
      draftRows.forEach((r, idx) => {
        const chk = document.querySelector(`[data-pr-chk="${idx}"]`);
        const qEl = document.querySelector(`[data-pr-qty="${idx}"]`);
        const nEl = document.querySelector(`[data-pr-note="${idx}"]`);
        if (chk) r.checked = chk.checked;
        if (qEl) r.qty = Math.max(0, parseInt(qEl.value, 10) || 0);
        if (nEl) r.item_note = nEl.value;
        const lineEl = document.querySelector(`[data-pr-line="${idx}"]`);
        const price = Number(prodMap[r.product_id]?.price) || 0;
        if (lineEl) lineEl.textContent = num((r.checked ? r.qty : 0) * price);
      });
      const t = calcTotals();
      const sumEl = document.getElementById("prLiveSummary");
      if (sumEl) {
        sumEl.innerHTML = `Đã chọn <b>${t.count}</b> mặt hàng · Tổng cộng <b>${num(t.totQty)} thùng</b> · Tổng kinh phí dự kiến: <b>${num(t.totAmt)} VNĐ</b> (<i>${esc(tienBangChu(t.totAmt))}</i>)`;
      }
    };

    document.querySelectorAll("[data-pr-chk]").forEach((el) => { el.onchange = () => { syncDraftDom(); renderDraft(); }; });
    document.querySelectorAll("[data-pr-qty], [data-pr-note]").forEach((el) => { el.oninput = syncDraftDom; });

    const addBtn = document.getElementById("btnAddPrLine");
    if (addBtn) {
      addBtn.onclick = () => {
        syncDraftDom();
        const addPid = parseInt(document.getElementById("prAddSku").value, 10);
        const p = prodMap[addPid];
        const dm = demMap[addPid] || {};
        if (p) {
          draftRows.push({
            checked: true,
            product_id: addPid,
            qty: dm.rec_qty > 0 ? dm.rec_qty : Math.max(20, p.safety || 50),
            item_note: dm.alert_lbl || "Bổ sung theo nhu cầu kho",
          });
          renderDraft();
        }
      };
    }

    document.getElementById("prForm").onsubmit = async (e) => {
      e.preventDefault();
      syncDraftDom();
      const selected = draftRows.filter((r) => r.checked && r.qty > 0).map((r) => ({
        product_id: r.product_id, qty: r.qty, item_note: r.item_note,
      }));
      if (!selected.length) return toast("Hãy chọn ít nhất 1 mặt hàng với số lượng > 0", false);
      try {
        const res = await api("/storage/purchase-requests", "POST", {
          items: selected,
          needed_date: hdrState.needed_date,
          priority: hdrState.priority,
          reason: hdrState.reason,
          note: hdrState.note,
        });
        closeModal();
        toast(`Đã lập ${res.req_no} — mở mẫu phiếu chuyển giao Bộ phận Mua hàng`);
        await window.route();
        openPrPreview(res.id);
      } catch (err) { toast(err.message, false); }
    };
  };

  renderDraft();
}

// Xem trước Mẫu Phiếu Yêu cầu Đặt hàng (Mẫu số 05 - YCMH) ngay trên web kèm nút Duyệt & In ra giấy / PDF
function openPrPreview(rid) {
  const prs = inv?.purchase_requests || [];
  const r = prs.find((x) => x.id === rid);
  if (!r) return;
  const [stLb, stCls] = PR_TAG[r.status] || [r.status, ""];
  const dateIso = String(r.created_at || today()).slice(0, 10);
  const itemRows = (r.items || []).map((it, i) => {
    const unitCap = (it.unit || "Thùng").charAt(0).toUpperCase() + (it.unit || "thùng").slice(1);
    return `<tr>
      <td class="c">${i + 1}</td>
      <td><b>${esc(it.product_name)}</b>${it.pack ? ` (${it.pack} đv/${esc(it.unit)})` : ""}<br><small style="color:var(--muted)">NCC gợi ý: ${esc(it.supplier || "Bộ phận Mua hàng chọn")} · ${esc(it.item_note || "")}</small></td>
      <td class="c"><b>${esc(it.sku)}</b></td>
      <td class="c">${esc(unitCap)}</td>
      <td class="c">${num(it.cur_av)}${it.incoming_qty ? `<br><small>+${num(it.incoming_qty)} đang về</small>` : ""}</td>
      <td class="c">ROP ${num(it.rop)}<br><small>SS ${num(it.safety)}</small></td>
      <td class="c"><b>${num(it.qty)}</b></td>
      <td class="r">${num(it.est_price)}</td>
      <td class="r"><b>${num(it.line_total)}</b></td>
    </tr>`;
  }).join("");

  const approveBtns = r.status === "pending" && can("po.reorder")
    ? `<button type="button" class="btn red" id="btnPrReject">✕ Từ chối đề xuất</button>
       <button type="button" class="btn ok" id="btnPrApprove">✓ Ký duyệt chuyển Bộ phận Mua hàng</button>`
    : "";

  openModal(`<div class="head card-head" style="margin-bottom:6px">
      <h2>Phiếu Yêu cầu Đặt hàng ${esc(r.req_no)} <span class="tag ${stCls}">${stLb}</span></h2>
      <button type="button" class="btn sm" id="btnPrintPrModal">${icon("download")} In / Xuất PDF chuyển Bộ phận Mua hàng</button>
    </div>
    <section class="pnk" aria-label="Mẫu phiếu yêu cầu đặt hàng 05-YCMH">
      <div class="pnk-top">
        <div><b>Đơn vị:</b> Hệ thống Kho Thông Minh StockOps<br><b>Bộ phận đề xuất:</b> Lưu trữ &amp; Kiểm soát Tồn kho (Nhóm 2)</div>
        <div class="r"><b>Mẫu số: 05 - YCMH</b><br><i>(Chứng từ nội bộ đề xuất đặt hàng<br>chuyển giao Bộ phận Mua hàng lên đơn PO)</i></div>
      </div>
      <div class="pnk-title">
        <h3>PHIẾU YÊU CẦU ĐẶT HÀNG BỔ SUNG KHO</h3>
        <small><i>${esc(ngayThangNam(dateIso))}</i> — Số phiếu: <b>${esc(r.req_no)}</b></small>
      </div>
      <div class="pnk-meta">
        <div>- <b>Kính gửi (Bộ phận tiếp nhận):</b> <b>Bộ phận Mua hàng &amp; Cung ứng (Purchasing Department)</b></div>
        <div>- <b>Người lập đề xuất:</b> ${esc(r.created_name)} (${esc(r.created_by)}) — <b>Mức độ ưu tiên:</b> ${r.priority === "urgent" ? `<span class="tag bad">Khẩn cấp (Dưới tồn an toàn SS)</span>` : `<span class="tag info">Thường (Theo chu kỳ ROP)</span>`} — <b>Ngày cần hàng về kho:</b> <b>${esc(dmy(r.needed_date))}</b></div>
        <div>- <b>Kho tiếp nhận dự kiến:</b> Kho Tổng StockOps — <b>Địa điểm:</b> KCN Sóng Thần 1, Bình Dương</div>
        <div>- <b>Căn cứ / Lý do đề xuất:</b> ${esc(r.reason || "")}</div>
        ${r.note ? `<div>- <b>Ghi chú gửi Bộ phận Mua hàng:</b> ${esc(r.note)}</div>` : ""}
      </div>
      <div class="scroll">
        <table class="pnk-tbl">
          <thead>
            <tr>
              <th style="width:36px">STT</th>
              <th>Tên, nhãn hiệu, quy cách hàng hóa &amp; NCC gợi ý</th>
              <th style="width:82px">Mã số</th>
              <th style="width:58px">ĐVT</th>
              <th style="width:84px">Tồn KD</th>
              <th style="width:84px">ROP / SS</th>
              <th style="width:86px">SL đề xuất mua</th>
              <th style="width:94px">Đơn giá DK (VNĐ)</th>
              <th style="width:110px">Thành tiền DK (VNĐ)</th>
            </tr>
            <tr class="sub-hd"><th>A</th><th>B</th><th>C</th><th>D</th><th>1</th><th>2</th><th>3</th><th>4</th><th>5 = 3×4</th></tr>
          </thead>
          <tbody>
            ${itemRows}
            <tr>
              <td></td><td class="c"><b>Cộng</b></td><td class="c"><b>x</b></td><td class="c"><b>x</b></td>
              <td class="c"><b>x</b></td><td class="c"><b>x</b></td>
              <td class="c"><b>${num(r.total_qty)}</b></td><td class="c"><b>x</b></td>
              <td class="r"><b>${num(r.total_amount)}</b></td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="pnk-foot">
        <div>- <b>Tổng giá trị dự kiến (viết bằng chữ):</b> <i>${esc(tienBangChu(r.total_amount))}</i></div>
        <div>- <b>Quy định bàn giao:</b> Kho chỉ xác định chủng loại &amp; số lượng thiếu hụt theo định mức tồn kho; <b>Bộ phận Mua hàng</b> tiếp nhận phiếu này để đàm phán nhà cung cấp và phát hành Đơn mua hàng (PO) chính thức.</div>
      </div>
      <div class="pnk-sigs">
        <div><b>Người lập phiếu</b><small>(Nhóm 2 - Lưu kho)</small><b>${esc(r.created_name)}</b></div>
        <div><b>Thủ kho / Quản lý kho</b><small>(Kiểm tra &amp; Phê duyệt)</small><b>${esc(r.approved_name || (r.status === "pending" ? "Chờ ký duyệt" : "—"))}</b></div>
        <div><b>Bộ phận Mua hàng</b><small>(Tiếp nhận &amp; Lên đơn PO)</small><span style="color:var(--muted)">Ký, ghi mã PO</span></div>
        <div><b>Kế toán / Giám đốc</b><small>(Phê duyệt ngân sách)</small><span style="color:var(--muted)">Ký, họ tên</span></div>
      </div>
    </section>
    <div class="acts">
      <button type="button" class="btn ghost" onclick="closeModal()">Đóng</button>
      ${approveBtns}
      <button type="button" class="btn" id="btnPrintPrModal2">In phiếu bàn giao Bộ phận Mua hàng</button>
    </div>`);

  document.querySelector("#modal .box").classList.add("xwide");
  document.getElementById("btnPrintPrModal").onclick = () => printPurchaseRequest(r.id);
  document.getElementById("btnPrintPrModal2").onclick = () => printPurchaseRequest(r.id);

  const handleApprove = async (act) => {
    try {
      await api(`/storage/purchase-requests/${r.id}/approve`, "POST", { action: act });
      closeModal();
      toast(act === "approve" ? `Đã ký duyệt ${r.req_no} — sẵn sàng in bàn giao Bộ phận Mua hàng` : `Đã từ chối ${r.req_no}`);
      await window.route();
      if (act === "approve") openPrPreview(r.id);
    } catch (e) { toast(e.message, false); }
  };
  if (document.getElementById("btnPrApprove")) document.getElementById("btnPrApprove").onclick = () => handleApprove("approve");
  if (document.getElementById("btnPrReject")) document.getElementById("btnPrReject").onclick = () => handleApprove("reject");
}

// Mở cửa sổ in chuẩn A4 cho Mẫu số 05 - YCMH (Phiếu Yêu cầu Đặt hàng gửi Bộ phận Mua hàng)
function printPurchaseRequest(rid) {
  const prs = inv?.purchase_requests || [];
  const r = prs.find((x) => x.id === rid);
  if (!r) return;
  const dateIso = String(r.created_at || today()).slice(0, 10);
  const stBanner = r.status === "approved"
    ? "ĐÃ PHÊ DUYỆT — CHÍNH THỨC CHUYỂN GIAO BỘ PHẬN MUA HÀNG LÊN ĐƠN PO"
    : (r.status === "rejected" ? "ĐÃ TỪ CHỐI — KHÔNG THỰC HIỆN MUA HÀNG" : "BẢN TRÌNH DUYỆT — CHỜ QUẢN LÝ KHO KÝ DUYỆT");

  const trs = (r.items || []).map((it, i) => {
    const unitCap = (it.unit || "Thùng").charAt(0).toUpperCase() + (it.unit || "thùng").slice(1);
    return `<tr>
      <td class="c">${i + 1}</td>
      <td>${esc(it.product_name)}${it.pack ? ` (Quy cách: ${it.pack} đv/${esc(it.unit)})` : ""}<br><i><small>NCC gợi ý: ${esc(it.supplier || "Bộ phận Mua hàng chỉ định")} — Lý do: ${esc(it.item_note || "")}</small></i></td>
      <td class="c">${esc(it.sku)}</td>
      <td class="c">${esc(unitCap)}</td>
      <td class="c">${num(it.cur_av)}${it.incoming_qty ? ` (+${num(it.incoming_qty)})` : ""}</td>
      <td class="c">${num(it.rop)} / ${num(it.safety)}</td>
      <td class="c"><b>${num(it.qty)}</b></td>
      <td class="r">${num(it.est_price)}</td>
      <td class="r"><b>${num(it.line_total)}</b></td>
    </tr>`;
  }).join("");

  const w = window.open("", "_blank", "width=940,height=800");
  if (!w) return toast("Trình duyệt đang chặn cửa sổ in — hãy cho phép popup", false);
  w.document.write(`<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><title>Phiếu yêu cầu đặt hàng ${esc(r.req_no)}</title>
    <style>body{font-family:"Times New Roman",Times,serif;padding:28px 36px;color:#111;line-height:1.5;font-size:14px}
    .hdr{display:flex;justify-content:space-between;align-items:flex-start}
    .hdr-r{text-align:center}
    .ttl{text-align:center;margin:14px 0 12px}
    .ttl h1{margin:0;font-size:20px;letter-spacing:.4px}
    .st-box{display:inline-block;margin-top:4px;padding:2px 10px;border:1px solid #222;font-size:12px;font-weight:700}
    .meta p{margin:4px 0}
    table{width:100%;border-collapse:collapse;margin:12px 0;font-size:13px}
    th,td{border:1px solid #222;padding:6px 7px;vertical-align:middle}
    th{text-align:center;font-weight:700}
    .c{text-align:center}.r{text-align:right}
    .sigs{display:grid;grid-template-columns:repeat(4,1fr);gap:14px;margin-top:22px;text-align:center}
    .sig-space{height:72px}
    @media print{.noprint{display:none}}</style></head><body>
    <div style="text-align:right;margin-bottom:8px" class="noprint">
      <button onclick="window.print()" style="padding:6px 14px;cursor:pointer;font-family:sans-serif">In / Lưu PDF chuyển giao Bộ phận Mua hàng</button>
    </div>
    <div class="hdr">
      <div><b>Đơn vị:</b> Hệ thống Kho Thông Minh StockOps<br><b>Bộ phận:</b> Lưu trữ &amp; Kiểm soát Tồn kho (Nhóm 2)</div>
      <div class="hdr-r"><b>Mẫu số: 05 - YCMH</b><br><i>(Chứng từ nội bộ đề xuất mua hàng bổ sung kho<br>chuyển giao Bộ phận Mua hàng phát hành PO)</i></div>
    </div>
    <div class="ttl">
      <h1>PHIẾU YÊU CẦU ĐẶT HÀNG</h1>
      <div><i>${esc(ngayThangNam(dateIso))}</i></div>
      <div>Số: <b>${esc(r.req_no)}</b></div>
      <div class="st-box">${esc(stBanner)}</div>
    </div>
    <div class="meta">
      <p>- Kính gửi (Bộ phận tiếp nhận): <b>Bộ phận Mua hàng &amp; Cung ứng (Purchasing Department)</b></p>
      <p>- Người lập đề xuất: <b>${esc(r.created_name)}</b> — Mức độ ưu tiên: ${r.priority === "urgent" ? "☑ Khẩn cấp (Dưới SS)   ☐ Thường" : "☐ Khẩn cấp   ☑ Thường (Chạm ROP)"} — Ngày cần hàng về kho: <b>${esc(dmy(r.needed_date))}</b></p>
      <p>- Kho tiếp nhận dự kiến: Kho Tổng StockOps — Địa điểm: KCN Sóng Thần 1, Bình Dương</p>
      <p>- Căn cứ / Lý do đề xuất: ${esc(r.reason || "")}</p>
      ${r.note ? `<p>- Ghi chú phối hợp gửi Bộ phận Mua hàng: ${esc(r.note)}</p>` : ""}
    </div>
    <table>
      <thead>
        <tr>
          <th style="width:34px">STT</th>
          <th>Tên, nhãn hiệu, quy cách, phẩm chất<br>vật tư, sản phẩm, hàng hóa &amp; NCC gợi ý</th>
          <th style="width:76px">Mã số</th>
          <th style="width:52px">ĐVT</th>
          <th style="width:78px">Tồn KD<br>(+Đang về)</th>
          <th style="width:76px">Ngưỡng<br>ROP / SS</th>
          <th style="width:78px">SL đề xuất<br>đặt mua</th>
          <th style="width:88px">Đơn giá DK<br>(VNĐ)</th>
          <th style="width:105px">Thành tiền DK<br>(VNĐ)</th>
        </tr>
        <tr><th>A</th><th>B</th><th>C</th><th>D</th><th>1</th><th>2</th><th>3</th><th>4</th><th>5</th></tr>
      </thead>
      <tbody>
        ${trs}
        <tr>
          <td></td><td class="c"><b>Cộng</b></td><td class="c"><b>x</b></td><td class="c"><b>x</b></td>
          <td class="c"><b>x</b></td><td class="c"><b>x</b></td>
          <td class="c"><b>${num(r.total_qty)}</b></td><td class="c"><b>x</b></td>
          <td class="r"><b>${num(r.total_amount)}</b></td>
        </tr>
      </tbody>
    </table>
    <div class="meta">
      <p>- Tổng kinh phí dự kiến (viết bằng chữ): <b><i>${esc(tienBangChu(r.total_amount))}</i></b></p>
      <p>- Chứng từ / Báo cáo gốc kèm theo: 01 Báo cáo Dự báo nhu cầu &amp; Cảnh báo điểm đặt hàng lại (ROP/SS) trích xuất từ Hệ thống Quản lý Kho StockOps.</p>
      <p>- Ghi chú bàn giao Bộ phận Mua hàng: Mã đơn PO chính thức do Bộ phận Mua hàng phát hành: ............................................ Ngày phát hành: ....../....../20......</p>
    </div>
    <div style="text-align:right;margin-top:8px"><i>${esc(ngayThangNam(dateIso))}</i></div>
    <div class="sigs">
      <div><b>Người lập phiếu</b><br><i>(Ký, họ tên)</i><div class="sig-space"></div><b>${esc(r.created_name)}</b></div>
      <div><b>Thủ kho / Quản lý kho</b><br><i>(Ký duyệt đề xuất)</i><div class="sig-space"></div><b>${esc(r.approved_name || "")}</b></div>
      <div><b>Bộ phận Mua hàng</b><br><i>(Tiếp nhận &amp; Lên PO)</i><div class="sig-space"></div><b>..............................</b></div>
      <div><b>Kế toán / Giám đốc</b><br><i>(Phê duyệt ngân sách)</i><div class="sig-space"></div><b>..............................</b></div>
    </div></body></html>`);
  w.document.close();
}

const SLOT_PRESETS = {
  balanced: { label: "Chuẩn cân bằng", w_abc: 1.0, w_fefo: 1.0, w_weight: 1.0, w_coi: 1.0, max_level: 0 },
  fast_abc: { label: "Ưu tiên xuất nhanh (ABC/COI)", w_abc: 2.2, w_fefo: 1.0, w_weight: 1.0, w_coi: 2.0, max_level: 2 },
  fefo_push: { label: "Ưu tiên đẩy cận hạn (FEFO)", w_abc: 1.0, w_fefo: 2.5, w_weight: 1.0, w_coi: 0.8, max_level: 2 },
  heavy_safe: { label: "An toàn hàng nặng / dễ vỡ", w_abc: 0.8, w_fefo: 1.0, w_weight: 2.5, w_coi: 1.0, max_level: 1 },
};

// Hộp thoại Nhóm 2: áp dụng công thức Slotting tối ưu, cho phép Nhóm 2 tinh chỉnh tham số công thức
// hoặc chọn/đổi trực tiếp vị trí kệ trước khi ra quyết định bố trí cuối cùng.
async function openPutawayModal(bid) {
  const b = (inv?.batches || []).find((x) => x.id === bid);
  if (!b) return;
  let params = {
    w_abc: 1.0, w_fefo: 1.0, w_weight: 1.0, w_coi: 1.0,
    fefo_days: b.fefo || 45, heavy_kg: 9.0, max_level: 0, prefer_rack: "", top_n: 5,
  };
  let chosenLoc = "";
  let customNote = "";
  let presetKey = "balanced";

  const fetchAndRender = async () => {
    let res;
    try {
      res = await api("/storage/slot-suggest", "POST", { product_id: b.product_id, qty: b.qty, exp: b.exp, params });
    } catch (e) { return toast(e.message, false); }

    const top1 = res.suggestions?.[0] || null;
    if (!chosenLoc || !(res.all_bins || []).some((x) => x.loc === chosenLoc)) {
      chosenLoc = top1 ? top1.loc : "";
    }
    const [qlb, qcls] = QC_TAG[b.q_status] || [b.q_status, ""];
    const maxZ = res.max_zone_level || 4;
    const lvlOpts = [
      [0, `Mọi tầng (Tầng 1–${maxZ})`],
      [1, "Chỉ Tầng 1 (sàn chịu lực nặng)"],
      ...(maxZ >= 2 ? [[2, "Tối đa Tầng 2 (Golden Zone)"]] : []),
      ...(maxZ >= 3 ? [[3, "Tối đa Tầng 3"]] : []),
    ];
    const rackOpts = [["", "Mọi dãy kệ"], ...(res.racks || []).map((r) => [r, `Ưu tiên Dãy ${r}`])];

    const sugRows = (res.suggestions || []).map((s, i) => {
      const bd = s.breakdown || {};
      const fmtS = (v) => (v > 0 ? `+${v}` : `${v || 0}`);
      const isSel = s.loc === chosenLoc;
      return `<tr style="${isSel ? "background:var(--primary-bg)" : ""}">
        <td><b>#${i + 1}</b></td>
        <td><span class="loc">${esc(s.loc)}</span></td>
        <td><b>${esc(s.spot)}</b></td>
        <td><small>ABC ${fmtS(bd.abc_golden)} · FEFO ${fmtS(bd.fefo)} · Tải ${fmtS(bd.weight_fragile)} · COI ${fmtS(bd.coi_penalty)}</small></td>
        <td class="r"><b>${s.score}</b></td>
        <td><small>${(s.reasons || []).map(esc).join(" · ")}</small></td>
        <td class="r"><button type="button" class="btn sm ${isSel ? "ok" : "ghost"}" data-pick-loc="${esc(s.loc)}">${isSel ? "✓ Đang chọn" : "Chọn ô này"}</button></td>
      </tr>`;
    }).join("");

    const binSelectOpts = (res.all_bins || []).map((x) =>
      `<option value="${esc(x.loc)}" ${x.loc === chosenLoc ? "selected" : ""}>${esc(x.loc)} — ${esc(x.spot)} (${x.score} điểm)</option>`,
    ).join("");

    openModal(`<div class="head card-head" style="margin-bottom:8px">
        <h2>Bố trí hàng hóa vào kệ (Quyết định của Nhóm 2) — Lô ${esc(b.batch_no)}</h2>
        <span class="tag ${qcls}">${qlb}</span>
      </div>

      <div class="pnk-specs">
        <div><small>Lô bàn giao từ Nhóm 1</small><b>${esc(b.sku)} · ${num(b.qty)} ${esc(b.unit || "thùng")}</b><small>${esc(b.name)}${b.po_no ? ` (${esc(b.po_no)})` : ""}</small></div>
        <div><small>Đặc tính vật lý &amp; Bảo quản</small><b>${esc(STORE[b.storage])} · ${b.weight_kg || 10} kg/thùng</b><small>${b.fragile ? "⚠ Hàng dễ vỡ/móp · " : ""}Khu ${esc(res.zone?.name || "")}</small></div>
        <div><small>Chỉ số ABC lấy hàng &amp; COI</small><b>Hạng ${esc(res.abc || "-")} (${res.freq || 0} lượt) · COI = ${res.coi ?? "-"}</b><small>Thể tích lô: ${res.vol_total ?? "-"} m³</small></div>
        <div><small>Hạn sử dụng FEFO</small><b>${dmy(b.exp)} (còn ${res.left_days} ngày)</b><small>${res.near_exp ? "⚠ Cận hạn — ưu tiên mặt trước" : "Còn dài hạn"}</small></div>
      </div>

      <div class="tune-box">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <b>Tinh chỉnh bộ công thức xếp kệ của Nhóm 2 (Slotting Formula)</b>
          <div class="tools">
            ${Object.entries(SLOT_PRESETS).map(([k, pr]) =>
              `<button type="button" class="btn sm ${presetKey === k ? "" : "ghost"}" data-preset="${k}">${esc(pr.label)}</button>`,
            ).join("")}
          </div>
        </div>
        <div class="formula-bar">Điểm vị trí = 100 + (${params.w_abc} × S_ABC_Golden) + (${params.w_fefo} × S_FEFO[≤${params.fefo_days}d]) + (${params.w_weight} × S_TảiTrọng[≥${params.heavy_kg}kg]) − (${params.w_coi} × P_COI)</div>
        <div class="tune-grid">
          <label>Trọng số ABC &amp; Golden Zone<input type="number" id="tnAbc" step="0.2" min="0" max="3" value="${params.w_abc}"></label>
          <label>Trọng số FEFO cận hạn<input type="number" id="tnFefo" step="0.2" min="0" max="3" value="${params.w_fefo}"></label>
          <label>Trọng số Tải trọng &amp; Dễ vỡ<input type="number" id="tnWgt" step="0.2" min="0" max="3" value="${params.w_weight}"></label>
          <label>Trọng số phạt COI<input type="number" id="tnCoi" step="0.2" min="0" max="3" value="${params.w_coi}"></label>
          <label>Ngưỡng cận hạn FEFO (ngày)<input type="number" id="tnFefoDays" min="1" max="365" value="${params.fefo_days}"></label>
          <label>Ngưỡng hàng nặng tầng 1 (kg)<input type="number" id="tnHeavyKg" step="0.5" min="1" max="50" value="${params.heavy_kg}"></label>
          <label>Giới hạn tầng kệ tối đa<select id="tnMaxLvl">${lvlOpts.map(([v, t]) => `<option value="${v}" ${Number(params.max_level) === Number(v) ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></label>
          <label>Lọc / Ưu tiên dãy kệ<select id="tnRack">${rackOpts.map(([v, t]) => `<option value="${esc(v)}" ${params.prefer_rack === v ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></label>
        </div>
        <div class="tools" style="margin-top:10px;justify-content:flex-end">
          <button type="button" class="btn sm" id="btnRecalcSlot">Tính lại phương án đề xuất</button>
        </div>
      </div>

      ${res.ok
        ? `<h3>Top phương án hệ thống đề xuất (trống ${num(res.free_cap)} thùng · ${(res.all_bins || []).length} ô thỏa điều kiện)</h3>
           ${table(["Hạng", "Ô kệ", "Tọa độ", "Phân rã điểm công thức", "Tổng điểm*", "Lý do đề xuất", ""], sugRows)}`
        : `<div class="callout bad">${esc(res.error)}</div>`}

      <form id="putawayForm" class="pane" style="margin-top:14px">
        <h3>Quyết định cuối cùng của Nhóm 2 (Lưu kho)</h3>
        <div id="putCompareTag" style="margin-bottom:10px"></div>
        <div class="form-grid">
          <label>Chọn từ danh sách mọi ô trống hợp lệ
            <select id="putBinSelect"><option value="">-- Chọn nhanh ô trống --</option>${binSelectOpts}</select>
          </label>
          <label>Mã vị trí kệ chốt cuối cùng (có thể tự gõ, vd ${esc(top1 ? top1.loc : "DRY-01")})
            <input name="loc" id="putLocInput" value="${esc(chosenLoc)}" required placeholder="vd DRY-07">
          </label>
          <label class="full">Ghi chú quyết định / lý do tinh chỉnh của Nhóm 2
            <input name="note" id="putNoteInput" value="${esc(customNote)}" placeholder="vd Chốt theo Top #1 Slotting hoặc ghi lý do đổi sang dãy/tầng khác...">
          </label>
        </div>
        <div class="acts" style="margin-top:12px">
          <button type="button" class="btn ghost" onclick="closeModal()">Đóng</button>
          <button class="btn ok">Xác nhận bố trí vào kệ</button>
        </div>
      </form>`);

    document.querySelector("#modal .box").classList.add("xwide");

    const updateDecisionBadge = () => {
      const cur = (document.getElementById("putLocInput")?.value || "").trim().toUpperCase();
      const tagBox = document.getElementById("putCompareTag");
      if (!tagBox) return;
      if (top1 && cur === top1.loc) {
        tagBox.innerHTML = `<span class="tag ok">✓ Đang chọn Phương án tối ưu #1 (${esc(top1.loc)} · ${esc(top1.spot)} · ${top1.score} điểm)</span>`;
      } else if (cur) {
        const foundBin = (res.all_bins || []).find((x) => x.loc === cur);
        tagBox.innerHTML = `<span class="tag info">✎ Nhóm 2 tinh chỉnh sang vị trí ${esc(cur)}${foundBin ? ` (${esc(foundBin.spot)} · ${foundBin.score} điểm)` : ""}${top1 ? ` thay cho đề xuất #1 (${esc(top1.loc)})` : ""}</span>`;
      } else {
        tagBox.innerHTML = `<span class="tag warn">Hãy chọn hoặc nhập mã ô kệ đích</span>`;
      }
    };
    updateDecisionBadge();

    const readParamsFromInputs = () => {
      customNote = document.getElementById("putNoteInput")?.value ?? customNote;
      params = {
        ...params,
        w_abc: parseFloat(document.getElementById("tnAbc").value) || 0,
        w_fefo: parseFloat(document.getElementById("tnFefo").value) || 0,
        w_weight: parseFloat(document.getElementById("tnWgt").value) || 0,
        w_coi: parseFloat(document.getElementById("tnCoi").value) || 0,
        fefo_days: parseInt(document.getElementById("tnFefoDays").value, 10) || 45,
        heavy_kg: parseFloat(document.getElementById("tnHeavyKg").value) || 9.0,
        max_level: parseInt(document.getElementById("tnMaxLvl").value, 10) || 0,
        prefer_rack: document.getElementById("tnRack").value || "",
      };
    };

    document.getElementById("btnRecalcSlot").onclick = () => { presetKey = ""; readParamsFromInputs(); fetchAndRender(); };
    document.querySelectorAll("[data-preset]").forEach((btn) => {
      btn.onclick = () => {
        const k = btn.dataset.preset;
        const pr = SLOT_PRESETS[k];
        if (!pr) return;
        presetKey = k;
        customNote = document.getElementById("putNoteInput")?.value ?? customNote;
        params = { ...params, w_abc: pr.w_abc, w_fefo: pr.w_fefo, w_weight: pr.w_weight, w_coi: pr.w_coi, max_level: pr.max_level };
        chosenLoc = "";
        fetchAndRender();
      };
    });
    document.querySelectorAll("[data-pick-loc]").forEach((btn) => {
      btn.onclick = () => {
        chosenLoc = btn.dataset.pickLoc;
        document.getElementById("putLocInput").value = chosenLoc;
        document.getElementById("putBinSelect").value = chosenLoc;
        updateDecisionBadge();
      };
    });
    document.getElementById("putBinSelect").onchange = (e) => {
      if (e.target.value) {
        chosenLoc = e.target.value;
        document.getElementById("putLocInput").value = chosenLoc;
        updateDecisionBadge();
      }
    };
    document.getElementById("putLocInput").oninput = (e) => {
      chosenLoc = e.target.value.trim().toUpperCase();
      document.getElementById("putBinSelect").value = chosenLoc;
      updateDecisionBadge();
    };

    document.getElementById("putawayForm").onsubmit = async (e) => {
      e.preventDefault();
      const locVal = document.getElementById("putLocInput").value.trim().toUpperCase();
      const noteVal = document.getElementById("putNoteInput").value.trim()
        || (top1 && locVal === top1.loc ? `Chốt đề xuất #1 (${top1.spot}, ${top1.score} điểm)` : `Nhóm 2 tinh chỉnh vị trí sang ${locVal}`);
      try {
        await api(`/storage/batches/${b.id}/putaway`, "POST", { loc: locVal, note: noteVal });
        closeModal();
        toast(`Đã bố trí lô ${b.batch_no} vào ô kệ ${locVal}`);
        window.route();
      } catch (err) { toast(err.message, false); }
    };
  };

  await fetchAndRender();
}

// Hộp thoại Nhóm 2 thẩm định Bảng đối chiếu 2 bên kiểu Excel (Chuẩn PO ↔ Thực giao tại Dock) và ra quyết định cuối cùng
function openDiscrepancyModal(did) {
  const d = (inv?.po_discrepancies || []).find((x) => x.id === did);
  if (!d) return;
  const poUom = d.po_uom || "thùng";
  const actUom = d.actual_uom || poUom;
  const skuOk = !!d.sku_ok;
  const uomOk = actUom.toLowerCase() === poUom.toLowerCase();
  const diffQ = (d.actual_qty || 0) - (d.po_qty || 0);
  const qtyOk = diffQ === 0;
  const dmgOk = (d.dmg_qty || 0) === 0;
  const expExpired = d.actual_exp <= (inv?.today || today());
  const expShort = !expExpired && !!d.po_exp && d.actual_exp < d.po_exp;
  const expOk = !expExpired && !expShort;
  const tempStd = d.storage === "frozen" ? "≤ -18°C" : (d.storage === "chilled" ? "2–8°C" : "15–35°C");
  let tempOk = true;
  if (d.measured_temp != null) {
    if (d.storage === "frozen" && d.measured_temp > -15) tempOk = false;
    if (d.storage === "chilled" && (d.measured_temp < 0 || d.measured_temp > 10)) tempOk = false;
  }
  const amtOk = d.diff_amount === 0;
  const DISC_ST = {
    pending: ["⚠ Đang chờ Nhóm 2 ra quyết định", "bad"],
    accepted: ["✓ Nhóm 2 đã chấp nhận thực nhập", "ok"],
    quarantined: ["⚠ Nhóm 2 nhận vào Khu Cách ly QC", "warn"],
    rejected: ["✕ Nhóm 2 từ chối — Đã lập RTV trả NCC", "bad"],
  };
  const [stLb, stCls] = DISC_ST[d.status] || [d.status, ""];
  const defDecision = expExpired || !tempOk || !skuOk ? (d.actual_qty > 0 && !expExpired ? "accept_quarantine" : "reject_all") : (d.actual_qty > 0 ? "accept_actual" : "reject_all");

  openModal(`<div class="head card-head" style="margin-bottom:8px">
      <h2>Đối chiếu lệch Phiếu Mua Hàng ${esc(d.po_no)} (${esc(d.disc_no)}) <span class="tag ${stCls}">${stLb}</span></h2>
      <span class="tag info">Quyết định thuộc Nhóm 2 (Lưu kho &amp; Kiểm soát tồn)</span>
    </div>

    <div class="xl-verdict bad" style="margin-top:4px">
      <b>⚠ HỒ SƠ CẢNH BÁO TỪ KHÂU NHẬN HÀNG (${esc(d.reported_name)} — ${dmyt(d.created_at)}):</b>
      Phát hiện <b>${(d.mismatches || []).length} chỉ tiêu không trùng khớp</b> với Phiếu Mua Hàng <b>${esc(d.po_no)}</b> của Bộ phận Mua hàng (NCC: <b>${esc(d.supplier || "-")}</b>${d.plate ? ` · Xe ${esc(d.plate)}` : ""}).
      ${d.inbound_note ? `<div style="margin-top:4px"><i>Ghi chú hiện trường tại Dock: "${esc(d.inbound_note)}"</i></div>` : ""}
    </div>

    <div class="xl-sheet">
      <div class="xl-bar">
        <b>📊 BẢNG ĐỐI CHIẾU 2 BÊN KIỂU EXCEL (Ô MÀU ĐỎ = KHÔNG TRÙNG KHỚP VỚI PHIẾU MUA HÀNG)</b>
        <span>Mã tham chiếu: <b>${esc(d.disc_no)}</b></span>
      </div>
      <div class="scroll">
        <table class="xl-tbl">
          <thead>
            <tr class="xl-cols">
              <th style="width:34px">#</th>
              <th style="width:19%">A — CHỈ TIÊU ĐỐI CHIẾU</th>
              <th style="width:27%">B — CHUẨN PHIẾU MUA HÀNG (PO)</th>
              <th style="width:27%">C — THỰC TẾ NCC GIAO TẠI DOCK</th>
              <th style="width:15%">D — ĐỘ LỆCH (C − B)</th>
              <th style="width:12%">E — KẾT QUẢ</th>
            </tr>
          </thead>
          <tbody>
            <tr class="xl-row ${skuOk ? "ok" : "mismatch"}">
              <td class="xl-rn">1</td>
              <td><b>Mã SKU &amp; Quy cách</b></td>
              <td class="xl-po"><b>${esc(d.sku)}</b> — ${esc(d.product_name)}</td>
              <td class="xl-act">${skuOk ? `✓ Đúng mã ${esc(d.sku)} &amp; quy cách` : "✕ Sai mã SKU / Sai quy cách bao bì"}</td>
              <td class="xl-diff">${skuOk ? "0 — Khớp chuẩn" : "Lệch mã / quy cách"}</td>
              <td class="xl-res">${skuOk ? "✓ Hợp lệ" : "✕ BÁO ĐỎ"}</td>
            </tr>
            <tr class="xl-row ${uomOk ? "ok" : "mismatch"}">
              <td class="xl-rn">2</td>
              <td><b>Đơn vị tính (ĐVT)</b></td>
              <td class="xl-po"><b>${esc(poUom)}</b></td>
              <td class="xl-act">${esc(actUom)}</td>
              <td class="xl-diff">${uomOk ? "0 — Đồng nhất" : `${esc(actUom)} ≠ ${esc(poUom)}`}</td>
              <td class="xl-res">${uomOk ? "✓ Hợp lệ" : "✕ LỆCH ĐVT"}</td>
            </tr>
            <tr class="xl-row ${qtyOk ? "ok" : "mismatch"}">
              <td class="xl-rn">3</td>
              <td><b>Số lượng hàng đạt chuẩn</b></td>
              <td class="xl-po"><b>${num(d.po_qty)} ${esc(poUom)}</b></td>
              <td class="xl-act"><b>${num(d.actual_qty)} ${esc(actUom)}</b></td>
              <td class="xl-diff">${qtyOk ? "0 (Đủ 100%)" : `${diffQ > 0 ? "+" : ""}${num(diffQ)} ${esc(poUom)}`}</td>
              <td class="xl-res">${qtyOk ? "✓ Giao đủ" : (diffQ < 0 ? "✕ THIẾU HÀNG" : "✕ GIAO DƯ")}</td>
            </tr>
            <tr class="xl-row ${dmgOk ? "ok" : "mismatch"}">
              <td class="xl-rn">4</td>
              <td><b>Hàng lỗi / móp vỡ tại Dock</b></td>
              <td class="xl-po"><b>0 ${esc(poUom)}</b> (Nguyên kiện)</td>
              <td class="xl-act">${num(d.dmg_qty)} ${esc(actUom)} lỗi/móp</td>
              <td class="xl-diff">${dmgOk ? "0 lỗi" : `+${num(d.dmg_qty)} ${esc(poUom)} lỗi`}</td>
              <td class="xl-res">${dmgOk ? "✓ Nguyên kiện" : "✕ CÓ HÀNG LỖI"}</td>
            </tr>
            <tr class="xl-row ${expOk ? "ok" : "mismatch"}">
              <td class="xl-rn">5</td>
              <td><b>Số lô &amp; Hạn sử dụng</b></td>
              <td class="xl-po">${d.po_exp ? `Cam kết ≥ <b>${dmy(d.po_exp)}</b>` : "Còn hạn lưu hành"}</td>
              <td class="xl-act">Lô <b>${esc(d.batch_no)}</b> · HSD <b>${dmy(d.actual_exp)}</b></td>
              <td class="xl-diff">${expOk ? "Đạt cam kết HSD" : (expExpired ? "Quá hạn sử dụng!" : "Ngắn hơn PO/ASN")}</td>
              <td class="xl-res">${expOk ? "✓ Hợp lệ" : "✕ LỆCH HSD"}</td>
            </tr>
            <tr class="xl-row ${tempOk ? "ok" : "mismatch"}">
              <td class="xl-rn">6</td>
              <td><b>Nhiệt độ bảo quản</b></td>
              <td class="xl-po"><b>${esc(tempStd)}</b> (${esc(STORE[d.storage])})</td>
              <td class="xl-act">${d.measured_temp != null ? `${d.measured_temp}°C` : "Không đo (Hàng khô)"}</td>
              <td class="xl-diff">${tempOk ? "Đạt ngưỡng" : `Vượt ngưỡng (${d.measured_temp}°C)`}</td>
              <td class="xl-res">${tempOk ? "✓ Hợp lệ" : "✕ VƯỢT NHIỆT"}</td>
            </tr>
            <tr class="xl-row ${amtOk ? "ok" : "mismatch"}">
              <td class="xl-rn">7</td>
              <td><b>Thành tiền đối chiếu</b></td>
              <td class="xl-po"><b>${num(d.po_amount)} đ</b></td>
              <td class="xl-act"><b>${num(d.actual_amount)} đ</b></td>
              <td class="xl-diff">${amtOk ? "0 đ" : `${d.diff_amount > 0 ? "+" : ""}${num(d.diff_amount)} đ`}</td>
              <td class="xl-res">${amtOk ? "✓ Khớp tiền" : "✕ LỆCH TIỀN"}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    ${d.status === "pending" && can("inv.adjust") ? `<form id="discResolveForm" class="pane" style="margin-top:12px">
      <h3>Quyết định cuối cùng của Nhóm 2 (Lưu kho &amp; Kiểm soát tồn kho)</h3>
      <div style="display:grid;gap:8px;margin-bottom:12px">
        <label style="display:flex;align-items:flex-start;gap:8px;margin:0;cursor:pointer">
          <input type="radio" name="decision" value="accept_actual" ${defDecision === "accept_actual" ? "checked" : ""} style="width:auto;margin-top:3px">
          <span><b>1. Chấp nhận nhập theo số lượng thực đạt</b> — Ghi nhận thực nhập vào hàng đợi xếp kệ, trả lại phần lỗi (nếu có) và báo chênh lệch cho Bộ phận Mua hàng đối chiếu công nợ với NCC.</span>
        </label>
        <label style="display:flex;align-items:flex-start;gap:8px;margin:0;cursor:pointer">
          <input type="radio" name="decision" value="accept_quarantine" ${defDecision === "accept_quarantine" ? "checked" : ""} style="width:auto;margin-top:3px">
          <span><b>2. Nhận tạm vào Khu Cách ly QC (Quarantine)</b> — Cho hạ hàng nhưng khóa xuất FEFO để chờ kiểm định chất lượng / chờ Bộ phận Mua hàng thương lượng với NCC.</span>
        </label>
        <label style="display:flex;align-items:flex-start;gap:8px;margin:0;cursor:pointer">
          <input type="radio" name="decision" value="reject_all" ${defDecision === "reject_all" ? "checked" : ""} style="width:auto;margin-top:3px">
          <span><b style="color:var(--bad)">3. Từ chối nhận toàn bộ chuyến hàng lệch</b> — Không nhập kho, lập biên bản RTV trả toàn bộ hàng cho xe NCC chở về.</span>
        </label>
      </div>
      <div class="form-grid">
        <label>Số lượng thực nhận chốt nhập kho (${esc(poUom)}) — áp dụng khi chọn phương án 1 hoặc 2
          <input type="number" name="final_qty" id="discFinalQty" min="0" value="${d.actual_qty}">
        </label>
        <label>Ghi chú quyết định của Nhóm 2 (lưu biên bản &amp; gửi Bộ phận Mua hàng / Nhập hàng)
          <input name="note" value="Nhóm 2 đã thẩm định bảng đối chiếu PO và chốt phương án xử lý" required>
        </label>
      </div>
      <div class="acts">
        <button type="button" class="btn ghost" onclick="closeModal()">Đóng</button>
        <button class="btn ok">Xác nhận Quyết định của Nhóm 2</button>
      </div>
    </form>` : `<div class="callout ${d.status === "rejected" ? "bad" : "ok"}">
      <b>Kết quả xử lý:</b> ${esc(stLb)}${d.decided_name ? ` bởi <b>${esc(d.decided_name)}</b> lúc ${dmyt(d.decided_at)}` : ""}.
      ${d.decision_note ? `<div>Ghi chú quyết định: ${esc(d.decision_note)}</div>` : ""}
    </div>
    <div class="acts"><button type="button" class="btn ghost" onclick="closeModal()">Đóng</button></div>`}`);

  document.querySelector("#modal .box").classList.add("xwide");
  const formEl = document.getElementById("discResolveForm");
  if (formEl) {
    formEl.onsubmit = async (e) => {
      e.preventDefault();
      const v = Object.fromEntries(new FormData(formEl));
      try {
        const res = await api(`/storage/discrepancies/${d.id}/resolve`, "POST", v);
        closeModal();
        toast(res.status === "rejected"
          ? `Nhóm 2 đã từ chối lô lệch & lập biên bản ${res.rej_no}`
          : `Nhóm 2 đã chốt tiếp nhận (${res.disc_no}) — lô đã chuyển sang danh sách chờ bố trí kệ`);
        window.route();
      } catch (err) { toast(err.message, false); }
    };
  }
}

Object.assign(window, {
  invTab, invToggleLots, applyIntelForm, resetIntelSection, invAdj, invQc, openBulkQcModal, invTransferModal,
  runSlotSuggest, openSkuPolicyModal, toggleRiskSelect, openSelectedCounts, openCountDecisionModal,
  openSlobDecisionModal, openBatchDisposalModal, openDisposalPreview, printDisposalSlip,
  openPurchaseReqModal, openPrPreview, printPurchaseRequest, openPutawayModal, openDiscrepancyModal,
});

async function render() {
  const qs = new URLSearchParams(intelCfg).toString();
  [inv, intel, prods] = await Promise.all([api("/inventory"), api("/storage/intel?" + qs), api("/products")]);
  const KIND = { IN: ["Nhập", "ok"], OUT: ["Xuất", "info"], ADJ: ["Điều chỉnh", "warn"] };
  const pendingLots = inv.batches.filter((b) => !b.zone || !b.bin);
  const slottedLots = inv.batches.filter((b) => b.zone && b.bin);
  const prs = inv.purchase_requests || [];
  const slobDecs = inv.slob_decisions || [];
  const poDiscs = inv.po_discrepancies || [];
  const pendDiscs = poDiscs.filter((x) => x.status === "pending");
  const pendPrCount = prs.filter((r) => r.status === "pending").length;
  const pendDispCount = slobDecs.filter((r) => r.status === "pending").length;

  const tabs = `<div class="tabs">
    <button class="${tab === "lots" ? "on" : ""}" onclick="invTab('lots')">1. Bảo quản lô &amp; điều chuyển${pendDiscs.length ? ` (⚠ ${pendDiscs.length} lệch PO)` : ""}</button>
    <button class="${tab === "slot" ? "on" : ""}" onclick="invTab('slot')">2. Xếp kệ &amp; dời kệ${pendingLots.length ? ` (${pendingLots.length} chờ xếp)` : ""}</button>
    <button class="${tab === "rop" ? "on" : ""}" onclick="invTab('rop')">3. Dự báo &amp; yêu cầu đặt hàng${pendPrCount ? ` (${pendPrCount} chờ duyệt)` : ""}</button>
    <button class="${tab === "cnt" ? "on" : ""}" onclick="invTab('cnt')">4. Kiểm kê &amp; kết luận RCA</button>
    <button class="${tab === "slob" ? "on" : ""}" onclick="invTab('slob')">5. Hàng chậm bán &amp; hủy hàng${pendDispCount ? ` (${pendDispCount} chờ duyệt)` : ""}</button>
  </div>`;

  const renderDiscrepancyCard = () => {
    if (!poDiscs.length) return "";
    const listToShow = pendDiscs.length ? pendDiscs : poDiscs.slice(0, 5);
    const dRows = listToShow.map((d) => {
      const redTags = (d.mismatches || []).map((m) => `<span class="tag bad" style="margin:2px 4px 2px 0">${esc(m.diff_txt)}</span>`).join("");
      const stBadge = d.status === "pending"
        ? `<span class="tag bad">Chờ Nhóm 2 quyết định</span>`
        : (d.status === "rejected" ? `<span class="tag bad">Đã từ chối trả NCC</span>` : `<span class="tag ok">${d.status === "quarantined" ? "Nhận vào Cách ly QC" : "Đã chấp nhận nhập"}</span>`);
      return `<tr style="${d.status === "pending" ? "background:#fff5f5" : ""}">
        <td><b>${esc(d.disc_no)}</b> · <span class="loc">${esc(d.po_no)}</span><small>${dmyt(d.created_at)} · Kiểm hàng: ${esc(d.reported_name)}</small></td>
        <td><b>${esc(d.sku)}</b> — ${esc(d.product_name)}<small>NCC: ${esc(d.supplier || "-")}</small></td>
        <td class="r">PO: <b>${num(d.po_qty)}</b> ${esc(d.po_uom)}<small>Thực đạt: <b style="color:${d.actual_qty === d.po_qty ? "var(--ok)" : "var(--bad)"}">${num(d.actual_qty)}</b>${d.dmg_qty ? ` · Lỗi: <b style="color:var(--bad)">${num(d.dmg_qty)}</b>` : ""}</small></td>
        <td>${redTags}${d.inbound_note ? `<small>${esc(d.inbound_note)}</small>` : ""}</td>
        <td>${stBadge}</td>
        <td class="r"><button class="btn sm ${d.status === "pending" ? "red" : "ghost"}" onclick="openDiscrepancyModal(${d.id})">${d.status === "pending" && can("inv.adjust") ? "Đối chiếu &amp; Ra quyết định" : "Xem bảng đối chiếu"}</button></td>
      </tr>`;
    }).join("");
    return `<div class="card" style="${pendDiscs.length ? "border:2px solid var(--bad);background:#fffafa" : ""}">
      <div class="head card-head">
        <h2>${pendDiscs.length ? `⚠ Cảnh báo Lệch đối chiếu Phiếu Mua Hàng (PO) — Chờ Nhóm 2 ra quyết định (${pendDiscs.length})` : `Lịch sử đối chiếu lệch PO gần đây (${poDiscs.length})`}</h2>
        <span class="tag ${pendDiscs.length ? "bad" : "ok"}">${pendDiscs.length ? "Chuyển giao từ khâu Nhận hàng — có chỉ tiêu không khớp PO" : "Không còn hồ sơ lệch PO chờ xử lý"}</span>
      </div>
      ${table(["Mã biên bản / PO", "Mặt hàng & NCC", "Chuẩn PO vs Thực giao*", "Các chỉ tiêu báo đỏ (Lệch PO)", "Trạng thái", "Quyết định Nhóm 2*"], dRows)}
    </div>`;
  };

  const renderPendingCard = (alwaysShow = false) => {
    if (!pendingLots.length && !alwaysShow) return "";
    const pRows = pendingLots.map((b) => {
      const [qlb, qcls] = QC_TAG[b.q_status] || [b.q_status, ""];
      const top = b.top_slot;
      const hintTxt = top
        ? `<span class="loc">${esc(top.loc)}</span> <b>${esc(top.spot)}</b><small>Điểm tối ưu: ${top.score} · ${(top.reasons || []).slice(0, 2).map(esc).join(" · ")}</small>`
        : `<span class="tag warn">Cần kiểm tra sức chứa</span>`;
      const actHtml = can("inv.adjust")
        ? `<button class="btn sm ok" onclick="openPutawayModal(${b.id})">Tinh chỉnh &amp; Chốt ô kệ</button>`
        : `<span class="tag warn">Chờ Nhóm 2 (Lưu kho) quyết định</span>`;
      return `<tr>
        <td><b>${esc(b.sku)}</b>${b.po_no ? ` <span class="loc">${esc(b.po_no)}</span>` : ""}<small>${esc(b.name)}</small></td>
        <td><b>${esc(b.batch_no)}</b><small>HSD ${dmy(b.exp)} (${b.shelf_pct}%)</small></td>
        <td class="r"><b>${num(b.qty)}</b> ${esc(b.unit || "thùng")}<small>${STORE[b.storage]} · ${b.weight_kg || 10}kg${b.fragile ? " · Dễ vỡ" : ""}</small></td>
        <td><span class="tag ${qcls}">${qlb}</span></td>
        <td>${hintTxt}</td>
        <td class="r">${actHtml}</td>
      </tr>`;
    }).join("");
    return `<div class="card" style="${pendingLots.length ? "border-color:var(--primary)" : ""}">
      <div class="head card-head">
        <h2>Hàng mới tiếp nhận chờ Nhóm 2 bố trí vào kệ (${pendingLots.length})</h2>
        <span class="tag ${pendingLots.length ? "warn" : "ok"}">${pendingLots.length ? "Bàn giao từ Nhóm 1 — chờ Nhóm 2 chốt vị trí" : "Không còn lô treo chờ xếp kệ"}</span>
      </div>
      ${pendingLots.length
        ? table(["SKU / PO", "Số lô & HSD", "Số lượng*", "Chất lượng", "Đề xuất tham khảo #1", "Quyết định Nhóm 2"], pRows)
        : `<p class="note" style="margin:0">Khi Nhóm 1 (Nhập hàng) bấm Nhận hàng tại Dock, lô hàng chưa tự vào kệ mà treo tại đây để Nhóm 2 tinh chỉnh công thức Slotting và chốt ô kệ.</p>`}
    </div>`;
  };

  let bodyHtml = "";
  if (tab === "lots") {
    const visibleLots = showAllLots ? slottedLots : slottedLots.slice(0, 40);
    const lotsRows = visibleLots.map((b) => {
      const [qlb, qcls] = QC_TAG[b.q_status] || [b.q_status, ""];
      const acts = can("inv.adjust") ? `<div class="tools" style="justify-content:flex-end">
        <button class="btn sm ghost" onclick="invTransferModal(${b.id})" ${b.locked ? "disabled" : ""}>Quyết định chuyển ô</button>
        <button class="btn sm ghost" onclick="invQc(${b.id})">Quyết định QC</button>
        <button class="btn sm ghost" onclick="invAdj(${b.id})" ${b.locked ? "disabled" : ""}>Điều chỉnh</button></div>` : "";
      return `<tr><td><b>${esc(b.sku)}</b><small>${esc(b.name)}</small></td>
        <td><b>${esc(b.batch_no)}</b>${b.locked ? ` <span class="tag info">Đang khóa</span>` : ""}</td>
        <td>${dmy(b.exp)} ${expTag(b.exp, inv.today, inv.near)}<small>Còn ${b.shelf_pct}% vòng đời</small></td>
        <td><span class="tag ${qcls}">${qlb}</span></td>
        <td>${loc(b.zone, b.bin)}</td>
        <td class="r">${num(b.qty)}</td><td class="r">${num(b.reserved)}</td><td class="r"><b>${num(b.qty - b.reserved)}</b></td>
        <td class="r">${acts}</td></tr>`;
    }).join("");

    const trRows = (inv.transfers || []).map((t) => `<tr><td>${dmyt(t.created_at)}</td>
      <td><b>${esc(t.sku)}</b> · ${esc(t.batch_no)} (${num(t.qty)} thùng)</td>
      <td>${loc(t.from_zone, t.from_bin)} → ${loc(t.to_zone, t.to_bin)}</td>
      <td><span class="tag ${t.status === "in_transit" ? "warn" : (t.status === "completed" ? "ok" : "")}">${t.status === "in_transit" ? "Đang vận chuyển (Chờ chốt đích)" : (t.status === "completed" ? "Đã nhập đích" : "Đã hủy")}</span><small>${esc(t.note)}</small></td>
      <td class="r">${t.status === "in_transit" && can("inv.adjust") ? `<div class="tools" style="justify-content:flex-end">
        <button class="btn sm ok" onclick="run(() => api('/storage/transfers/${t.id}/confirm', 'POST', {action:'complete'}), 'Đã xác nhận nhập đích')">Xác nhận nhập đích</button>
        <button class="btn sm ghost" onclick="run(() => api('/storage/transfers/${t.id}/confirm', 'POST', {action:'cancel'}), 'Đã hủy lệnh chuyển')">Hủy lệnh</button></div>` : esc(t.confirmed_by || "-")}</td></tr>`).join("");

    const envWarns = (intel.capacity.zones || []).filter((z) => !z.temp_ok);
    const hist = inv.txs.map((t) => `<tr><td>${dmyt(t.ts)}</td><td><span class="tag ${KIND[t.kind][1]}">${KIND[t.kind][0]}</span></td>
      <td>${esc(t.sku)}</td><td>${esc(t.batch_no)}</td><td class="r">${t.qty > 0 ? "+" : ""}${num(t.qty)}</td><td>${esc(t.note)}</td>
      <td>${esc(t.who || "Hệ thống")}</td></tr>`).join("");

    bodyHtml = `${envWarns.length ? `<div class="callout bad" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
        <div><b>Cảnh báo môi trường bảo quản:</b> ${envWarns.map((z) => `${esc(z.name)} đang ${z.temp}°C (chuẩn ${z.tmin}..${z.tmax}°C)`).join(" · ")}. Hệ thống chỉ cảnh báo, <b>không tự khóa cứng kho</b> — Nhóm 2 kiểm tra thực tế và ra quyết định khoanh vùng lô bị ảnh hưởng.</div>
        ${can("inv.adjust") ? `<div class="tools">${envWarns.map((z) => `<button class="btn sm red" onclick="openBulkQcModal('${esc(z.code)}')">Xử lý lô khu ${esc(z.code)}</button>`).join("")}</div>` : ""}
      </div>` : ""}
      ${renderDiscrepancyCard()}
      ${renderPendingCard(false)}
      <div class="card">
        <div class="head card-head">
          <h2>Tồn kho trên kệ, Trạng thái chất lượng &amp; Quyết định điều phối của Nhóm 2</h2>
          <div class="tools">
            ${slottedLots.length > 40 ? `<button class="btn sm ghost" onclick="invToggleLots()">${showAllLots ? "Thu gọn (40 lô)" : `Xem tất cả ${slottedLots.length} lô`}</button>` : ""}
            ${can("inv.adjust") ? `<button class="btn sm ghost" onclick="openBulkQcModal()">Quyết định QC nhiều lô cùng đợt</button>` : ""}
          </div>
        </div>
        ${table(["Sản phẩm", "Lô", "Hạn dùng", "Chất lượng", "Vị trí", "Thực có*", "Đã giữ*", "Khả dụng*", "Quyết định Nhóm 2*"], lotsRows)}
        ${!showAllLots && slottedLots.length > 40 ? `<p class="sub">Đang hiển thị 40 lô gần hạn nhất trong tổng ${slottedLots.length} lô trên kệ.</p>` : ""}
      </div>
      <div class="card"><h2>Lệnh điều chuyển giữa vị trí / khu (Nhóm 2 xác nhận 2 đầu)</h2>${table(["Thời gian", "Lô hàng", "Nguồn → Đích", "Trạng thái", "Quyết định bước 2*"], trRows)}</div>
      <div class="card"><h2>Lịch sử giao dịch kho</h2>${table(["Thời gian", "Loại", "SKU", "Lô", "SL*", "Ghi chú", "Người làm"], hist)}</div>`;
  } else if (tab === "slot") {
    const zCards = intel.capacity.zones.map((z) => `<tr><td><b>${esc(z.name)}</b> (${z.code})<small>${z.temp}°C · ẩm ${z.hum}%</small></td>
      <td>${hbar("Thùng", z.pct, `${num(z.used_qty)}/${num(z.cap_qty)} (${z.pct}%)`, capCls(z.pct))}</td>
      <td>${z.used_bins}/${z.total_bins} ô (${z.bin_pct}%)<small>Thể tích ~${z.vol_used}/${z.vol_cap} m³</small></td>
      <td>${z.honeycomb ? `<span class="tag warn">${z.honeycomb} ô trống rải rác</span>` : `<span class="tag ok">Gọn</span>`}
        ${z.overload_warn ? ` <span class="tag bad">Sắp quá tải</span>` : ""}</td></tr>`).join("");
    const resRows = intel.capacity.reslots.map((r) => `<tr><td><b>${esc(r.sku)}</b> · ${esc(r.batch_no)} (${num(r.qty)} thùng)<small>Còn ${r.left_days} ngày · Hạng ${esc(r.abc)}</small></td>
      <td>${loc(r.from_zone, r.from_bin)} → ${loc(r.to_zone, r.to_bin)}<small>${esc(r.from_spot)} → ${esc(r.to_spot)}</small></td>
      <td><span class="tag ok">ROI ${r.roi}×</span><small>Tiết kiệm ${r.saving} / phí ${r.move_cost}</small></td><td>${esc(r.reason)}</td>
      <td class="r">${can("inv.adjust") ? `<button class="btn sm" onclick="invTransferModal(${r.batch_id}, '${r.to_zone}', ${r.to_bin}, '${esc(r.reason)}')">Xem xét &amp; Quyết định dời</button>` : ""}</td></tr>`).join("");
    const sugHtml = slotRes ? (slotRes.ok
      ? `<div class="callout ok"><b>Kết quả mô phỏng Slotting cho ${esc(slotRes.product.sku)}:</b> Nhóm <b>${slotRes.abc}</b> (${slotRes.freq} lượt xuất) · COI = <b>${slotRes.coi}</b> · Khu <b>${esc(slotRes.zone.name)}</b> (trống ${num(slotRes.free_cap)} thùng)</div>
         ${table(["Hạng", "Mã vị trí", "Tọa độ kệ", "Điểm*", "Lý do đề xuất"], slotRes.suggestions.map((s, i) =>
           `<tr><td><b>#${i + 1}</b></td><td>${loc(s.zone, s.bin)}</td><td>${esc(s.spot)}</td><td class="r"><b>${s.score}</b></td><td>${s.reasons.map(esc).join(" · ")}</td></tr>`).join(""))}`
      : `<div class="callout bad">${esc(slotRes.error)}</div>`) : `<p class="note">Mô phỏng thử nghiệm bộ trọng số Slotting cho SKU bất kỳ (các lô thật chờ xếp nằm ở bảng trên cùng).</p>`;

    bodyHtml = `${pendDiscs.length ? renderDiscrepancyCard() : ""}${renderPendingCard(true)}
      <div class="card">
        <div class="head card-head">
          <h2>Đề xuất sắp xếp lại kệ (Re-slotting) &amp; Bộ tiêu chí của Nhóm 2</h2>
          <button type="button" class="btn sm ghost" onclick="resetIntelSection('reslot')">Khôi phục mặc định</button>
        </div>
        <form onsubmit="applyIntelForm(event)" class="tune-box" style="margin-top:0">
          <div class="tune-grid">
            <label>Ngưỡng ROI tối thiểu để đề xuất<input type="number" name="min_roi" step="0.1" min="0.5" max="10" value="${intelCfg.min_roi}"></label>
            <label>Ngưỡng cận hạn ưu tiên hạ tầng (ngày)<input type="number" name="reslot_fefo_days" min="3" max="180" value="${intelCfg.reslot_fefo_days}"></label>
            <label>Chi phí 1 lần dời kệ ước tính<input type="number" name="move_cost" step="1" min="5" max="200" value="${intelCfg.move_cost}"></label>
            <label>Tầng đích tối đa ưu tiên dời về
              <select name="target_max_level">
                <option value="1" ${Number(intelCfg.target_max_level) === 1 ? "selected" : ""}>Tầng 1 (mặt sàn dễ lấy nhất)</option>
                <option value="2" ${Number(intelCfg.target_max_level) === 2 ? "selected" : ""}>Tầng 1 – Tầng 2 (Golden Zone)</option>
              </select>
            </label>
          </div>
          <div class="tools" style="margin-top:10px;justify-content:flex-end">
            <button class="btn sm">Áp dụng tiêu chí &amp; Quét lại ứng viên dời kệ</button>
          </div>
        </form>
        ${table(["Lô hàng", "Phương án dời gợi ý", "ROI ước tính", "Lý do đề xuất", "Quyết định Nhóm 2*"], resRows)}
      </div>
      <div class="card"><h2>Mô phỏng &amp; Kiểm thử bộ trọng số Slotting (ABC + COI + Golden Zone + FEFO + Tải trọng)</h2>
      <form onsubmit="runSlotSuggest(event)" class="tune-box" style="margin-top:0">
        <div class="tune-grid">
          <label style="grid-column:span 2">Sản phẩm mô phỏng<select name="product_id">${prods.map((p) => `<option value="${p.id}">${esc(p.sku)} — ${esc(p.name)} (${STORE[p.storage]})</option>`).join("")}</select></label>
          <label>Số lượng (thùng)<input name="qty" type="number" value="80" min="1" required></label>
          <label>Hạn sử dụng giả định<input name="exp" type="date"></label>
          <label>Trọng số ABC/Golden<input name="w_abc" type="number" step="0.2" min="0" max="3" value="1.0"></label>
          <label>Trọng số FEFO<input name="w_fefo" type="number" step="0.2" min="0" max="3" value="1.0"></label>
          <label>Trọng số Tải trọng<input name="w_weight" type="number" step="0.2" min="0" max="3" value="1.0"></label>
          <label>Giới hạn tầng tối đa
            <select name="max_level"><option value="0">Mọi tầng</option><option value="1">Chỉ Tầng 1</option><option value="2">Tối đa Tầng 2</option><option value="3">Tối đa Tầng 3</option></select>
          </label>
        </div>
        <div class="tools" style="margin-top:10px;justify-content:flex-end"><button class="btn sm">Chạy mô phỏng vị trí</button></div>
      </form>${sugHtml}</div>
      <div class="card"><h2>Phân tích sức chứa &amp; Ô trống rải rác (Honeycombing)</h2>${table(["Khu kho", "Mức lấp đầy", "Ô kệ / Thể tích", "Cảnh báo"], zCards)}</div>`;
  } else if (tab === "rop") {
    const aCls = { crit: "bad", high: "bad", warn: "warn", ok: "ok" };
    const needList = intel.demand.filter((d) => d.rec_qty > 0);
    const activePrByPid = {};
    for (const r of prs) {
      if (r.status === "rejected") continue;
      for (const it of (r.items || [])) {
        if (!activePrByPid[it.product_id]) activePrByPid[it.product_id] = { req_no: r.req_no, qty: it.qty, status: r.status, id: r.id };
      }
    }

    const prRows = prs.map((r) => {
      const [stLb, stCls] = PR_TAG[r.status] || [r.status, ""];
      const skuTxt = (r.items || []).slice(0, 3).map((it) => `<b>${esc(it.sku)}</b> (${num(it.qty)})`).join(", ")
        + ((r.items || []).length > 3 ? ` +${r.items.length - 3} mã` : "");
      let acts = `<button class="btn sm ghost" onclick="openPrPreview(${r.id})">Xem mẫu phiếu</button>
        <button class="btn sm" onclick="printPurchaseRequest(${r.id})">In phiếu chuyển Mua hàng</button>`;
      if (r.status === "pending" && can("po.reorder")) {
        acts = `<button class="btn sm ok" onclick="run(() => api('/storage/purchase-requests/${r.id}/approve', 'POST', {action:'approve'}), 'Đã ký duyệt ${esc(r.req_no)} — sẵn sàng in chuyển Bộ phận Mua hàng')">Duyệt phiếu</button> ` + acts;
      }
      return `<tr>
        <td><b>${esc(r.req_no)}</b><small>${dmyt(r.created_at)}</small>
          ${r.priority === "urgent" ? `<span class="tag bad">Khẩn cấp</span>` : `<span class="tag info">Thường</span>`}</td>
        <td>${skuTxt}<small>Cần hàng về kho: <b>${dmy(r.needed_date)}</b> · Người lập: ${esc(r.created_name)}</small></td>
        <td class="r"><b>${num(r.total_qty)} thùng</b> (${r.item_count} mã)<small>${vnd(r.total_amount)}</small></td>
        <td><span class="tag ${stCls}">${stLb}</span>${r.approved_name ? `<small>Người duyệt: ${esc(r.approved_name)}</small>` : ""}</td>
        <td class="r"><div class="tools" style="justify-content:flex-end">${acts}</div></td>
      </tr>`;
    }).join("");

    const rowsHtml = intel.demand.map((d) => {
      const exPr = activePrByPid[d.product_id];
      const prHint = exPr ? `<small style="color:var(--primary)">Đã lập <button type="button" class="lnk" onclick="openPrPreview(${exPr.id})">${esc(exPr.req_no)}</button> (+${num(exPr.qty)})</small>` : "";
      const polBtn = can("inv.adjust") ? `<button class="btn sm ghost" onclick="openSkuPolicyModal(${d.product_id})">Định mức SKU</button>` : "";
      const buyBtn = d.rec_qty > 0
        ? (can("inv.adjust")
          ? `<button class="btn sm" onclick="openPurchaseReqModal(${d.product_id}, ${d.rec_qty})">Yêu cầu mua +${num(d.rec_qty)}</button>`
          : `<b>Đề xuất +${num(d.rec_qty)}</b>`)
        : "";
      return `<tr><td><b>${esc(d.sku)}</b><small>${esc(d.name)}</small><span class="tag">${d.abc} · ${esc(d.sb_class)}</span></td>
        <td><b>${d.forecast_day}/ngày</b><small>7 ngày: ${num(d.forecast_7d)} · ${esc(d.model)}</small><small>MAE ${d.mae_model} vs Naive ${d.mae_naive}</small></td>
        <td class="r"><b>${num(d.av)}</b><small>Đang về +${num(d.incoming)} · IP=${num(d.inv_pos)}</small></td>
        <td class="r">ROP ${num(d.rop)}<small>SS chốt ${num(d.safety)} · EOQ ${num(d.eoq)}</small></td>
        <td class="r"><b>${d.doc} ngày</b><small>Lead ${d.lead_days} ngày</small></td>
        <td><span class="tag ${aCls[d.alert]}">${esc(d.alert_lbl)}</span>${d.cap_note ? `<small>${esc(d.cap_note)}</small>` : ""}</td>
        <td class="r"><div class="tools" style="justify-content:flex-end">${polBtn} ${buyBtn}</div>${prHint}</td></tr>`;
    }).join("");

    bodyHtml = `<div class="callout info">
        <b>Vai trò ra quyết định của Nhóm 2 (CV2):</b> Nhóm 2 thiết lập <b>chính sách dự báo &amp; mức phục vụ (Service Level)</b>, trực tiếp quyết định <b>Định mức Tồn an toàn (SS) / Lead time</b> của từng SKU và chốt danh mục lập <b>Phiếu Yêu cầu Đặt hàng (Mẫu 05 - YCMH)</b> gửi Bộ phận Mua hàng (Kho không tự lên đơn PO).
      </div>
      <div class="card">
        <div class="head card-head">
          <h2>Chính sách Dự báo nhu cầu &amp; Định mức Bổ sung của Nhóm 2</h2>
          <button type="button" class="btn sm ghost" onclick="resetIntelSection('rop')">Khôi phục mặc định</button>
        </div>
        <form onsubmit="applyIntelForm(event)" class="tune-box" style="margin-top:0;margin-bottom:0">
          <div class="tune-grid">
            <label>Khung lịch sử phân tích
              <select name="horizon">
                ${[7, 14, 21, 30].map((h) => `<option value="${h}" ${Number(intelCfg.horizon) === h ? "selected" : ""}>${h} ngày gần nhất</option>`).join("")}
              </select>
            </label>
            <label>Quyết định chọn mô hình dự báo
              <select name="model_override">
                <option value="auto" ${intelCfg.model_override === "auto" ? "selected" : ""}>Tự động so khớp Baseline Naive</option>
                <option value="WMA" ${intelCfg.model_override === "WMA" ? "selected" : ""}>Nhóm 2 chọn WMA (Trung bình trọng số)</option>
                <option value="Holt-damped" ${intelCfg.model_override === "Holt-damped" ? "selected" : ""}>Nhóm 2 chọn Holt-damped (Xu hướng)</option>
                <option value="Croston" ${intelCfg.model_override === "Croston" ? "selected" : ""}>Nhóm 2 chọn Croston (Nhu cầu gián đoạn)</option>
                <option value="Naive" ${intelCfg.model_override === "Naive" ? "selected" : ""}>Nhóm 2 chọn Naive (Thận trọng)</option>
              </select>
            </label>
            <label>Mức phục vụ nhóm A (%)<input type="number" name="sl_a" step="0.5" min="80" max="99.5" value="${intelCfg.sl_a}"></label>
            <label>Mức phục vụ nhóm B (%)<input type="number" name="sl_b" step="0.5" min="80" max="99.5" value="${intelCfg.sl_b}"></label>
            <label>Mức phục vụ nhóm C (%)<input type="number" name="sl_c" step="0.5" min="80" max="99.5" value="${intelCfg.sl_c}"></label>
            <label>Số ngày dự trữ mục tiêu (Cover)<input type="number" name="cover_days" min="1" max="45" value="${intelCfg.cover_days}"></label>
            <label>Tỷ lệ chi phí lưu kho năm (% EOQ)<input type="number" name="hold_rate" step="1" min="5" max="60" value="${intelCfg.hold_rate}"></label>
            <div style="display:flex;align-items:flex-end"><button class="btn sm" style="width:100%">Áp dụng chính sách &amp; Tính lại</button></div>
          </div>
        </form>
      </div>
      <div class="card">
        <div class="head card-head">
          <h2>Phiếu Yêu cầu Đặt hàng chuyển giao Bộ phận Mua hàng (${prs.length})</h2>
          ${can("inv.adjust") ? `<div class="tools">
            <button class="btn" onclick="openPurchaseReqModal()">+ Lập phiếu yêu cầu gộp (${needList.length} mã cần mua)</button>
          </div>` : ""}
        </div>
        ${prs.length
          ? table(["Số phiếu / Ưu tiên", "Mặt hàng đề xuất & Ngày cần", "Tổng SL / Kinh phí DK*", "Trạng thái phê duyệt", "Biểu mẫu bàn giao"], prRows)
          : `<p class="note" style="margin:0">Chưa có Phiếu Yêu cầu Đặt hàng nào. Bấm <b>+ Lập phiếu yêu cầu gộp</b> hoặc nút <b>Yêu cầu mua</b> ở từng dòng SKU để tạo &amp; in mẫu phiếu chuyển cho Bộ phận Mua hàng.</p>`}
      </div>
      <div class="card"><h2>Bảng phân tích Dự báo, ROP/SS &amp; Quyết định của Nhóm 2</h2>
        ${table(["SKU / Phân loại", "Dự báo & Mô hình", "Tồn / IP*", "ROP / SS*", "DOC*", "Cảnh báo", "Quyết định Nhóm 2*"], rowsHtml)}</div>`;
  } else if (tab === "cnt") {
    const riskRows = intel.risks.map((r) => `<tr>
      ${can("inv.adjust") ? `<td class="c"><input type="checkbox" ${r.locked ? "disabled" : ""} ${selectedCountBids.has(r.batch_id) ? "checked" : ""} onchange="toggleRiskSelect(${r.batch_id}, this.checked)"></td>` : ""}
      <td><b>${esc(r.sku)}</b> · ${esc(r.batch_no)}<small>${esc(r.name)}</small></td>
      <td>${loc(r.zone, r.bin)} <span class="tag" title="ABC theo giá trị">ABC: ${r.abc}</span></td>
      <td class="r">${num(r.qty)}<small>${vnd(r.value)}</small></td>
      <td><span class="tag ${r.risk_score >= 60 ? "bad" : (r.risk_score >= 35 ? "warn" : "ok")}">${r.risk_score} điểm</span></td>
      <td>${esc(r.reasons)}</td>
      <td class="r">${can("inv.adjust") ? `<button class="btn sm" ${r.locked ? "disabled" : ""} onclick="run(() => api('/storage/counts', 'POST', {batch_id:${r.batch_id}}), 'Đã mở đợt kiểm kê & khóa vị trí')">${r.locked ? "Đang khóa" : "Mở kiểm kê"}</button>` : ""}</td></tr>`).join("");

    const cntRows = (inv.counts || []).map((c) => {
      const [lb, cls] = CNT_TAG[c.status] || [c.status, ""];
      let act = "";
      if (can("inv.adjust")) {
        if (c.status === "open" || c.status === "recount") {
          act += `<button class="btn sm" onclick="openCountDecisionModal(${c.id})">${c.status === "recount" ? "Đếm lại & Kết luận RCA" : "Nhập đếm & Kết luận RCA"}</button>`;
        }
        if (c.status === "pending_approve" || c.status === "recount") {
          act += ` <button class="btn sm ok" ${can("inv.approve") ? "" : "disabled title='Chỉ Quản lý kho phê duyệt điều chỉnh tồn'"} onclick="run(() => api('/storage/counts/${c.id}/approve', 'POST', {action:'approve'}), 'Đã duyệt điều chỉnh & mở khóa vị trí')">Duyệt điều chỉnh</button>`;
        }
        if (c.status !== "approved" && c.status !== "rejected") {
          act += ` <button class="btn sm ghost" ${can("inv.approve") ? "" : "disabled"} onclick="run(() => api('/storage/counts/${c.id}/approve', 'POST', {action:'reject'}), 'Đã hủy đợt kiểm kê')">Hủy</button>`;
        }
      }
      return `<tr><td><b>#${c.id}</b> · ${esc(c.sku)} (${esc(c.batch_no)})<small>${loc(c.zone, c.bin)} · ${dmyt(c.created_at)}</small></td>
        <td class="r">HT: ${num(c.q_system)}<small>TT: ${c.q_physical ?? "-"}</small></td>
        <td class="r"><b>${c.q_physical == null ? "-" : (c.variance > 0 ? "+" : "") + num(c.variance)}</b><small>${c.val_diff ? vnd(Math.abs(c.val_diff)) : ""}</small></td>
        <td><span class="tag ${cls}">${lb}</span><small>${esc(c.approval_level || "")}</small></td>
        <td>${esc(c.rca_hint || "Chờ Nhóm 2 nhập số đếm & kết luận RCA")}${c.confirmed_rca ? `<small style="color:var(--ok)">✓ Nhóm 2 xác thực (${esc(c.counted_by || "")})</small>` : ""}</td>
        <td class="r"><div class="tools" style="justify-content:flex-end">${act}</div></td></tr>`;
    }).join("");

    const riskHeads = [...(can("inv.adjust") ? ["Chọn"] : []), "SKU / Lô", "Vị trí", "Tồn / Giá trị*", "Điểm rủi ro", "Yếu tố rủi ro", "Quyết định*"];
    bodyHtml = `<div class="callout info">
        <b>Vai trò ra quyết định của Nhóm 2 trong Kiểm kê (CV3):</b> Nhóm 2 tự tinh chỉnh <b>trọng số chấm điểm rủi ro</b> để chọn các lô mở kiểm kê; khi phát sinh lệch, hệ thống chỉ gợi ý giả thuyết RCA, còn <b>Nhóm 2 trực tiếp xác minh nguyên nhân gốc rễ tại kệ và quyết định Yêu cầu đếm lại hay Chốt biên bản trình Quản lý kho phê duyệt</b>.
      </div>
      <div class="card"><h2>Đợt kiểm kê đang mở / Kết luận nguyên nhân gốc rễ (RCA) của Nhóm 2</h2>
        ${table(["Đợt / Lô", "HT vs TT*", "Chênh lệch*", "Trạng thái / Cấp duyệt", "Kết luận nguyên nhân (RCA)", "Quyết định*"], cntRows)}</div>
      <div class="card">
        <div class="head card-head">
          <h2>Chấm điểm ưu tiên kiểm kê theo bộ trọng số của Nhóm 2 (${intel.risks.length} lô)</h2>
          <div class="tools">
            <button type="button" class="btn sm ghost" onclick="resetIntelSection('risk')">Khôi phục trọng số</button>
            ${can("inv.adjust") ? `<button type="button" class="btn sm ok" id="btnBatchCount" onclick="openSelectedCounts()">Mở kiểm kê các lô đã chọn (${selectedCountBids.size})</button>` : ""}
          </div>
        </div>
        <form onsubmit="applyIntelForm(event)" class="tune-box" style="margin-top:0">
          <div class="tune-grid">
            <label>Trọng số Giá trị tồn (%)<input type="number" name="rw_val" min="0" max="100" value="${intelCfg.rw_val}"></label>
            <label>Trọng số Tần suất lấy (%)<input type="number" name="rw_freq" min="0" max="100" value="${intelCfg.rw_freq}"></label>
            <label>Trọng số Lịch sử lệch (%)<input type="number" name="rw_err" min="0" max="100" value="${intelCfg.rw_err}"></label>
            <label>Trọng số Cận hạn (%)<input type="number" name="rw_exp" min="0" max="100" value="${intelCfg.rw_exp}"></label>
            <label>Trọng số Dễ vỡ (%)<input type="number" name="rw_frag" min="0" max="100" value="${intelCfg.rw_frag}"></label>
            <label>Trọng số Mật độ giao dịch (%)<input type="number" name="rw_ops" min="0" max="100" value="${intelCfg.rw_ops}"></label>
            <label>Lọc điểm rủi ro tối thiểu<input type="number" name="min_risk" min="0" max="95" value="${intelCfg.min_risk}"></label>
            <div style="display:flex;align-items:flex-end"><button class="btn sm" style="width:100%">Chấm lại điểm rủi ro</button></div>
          </div>
        </form>
        ${table(riskHeads, riskRows)}
      </div>`;
  } else {
    const decRows = slobDecs.map((r) => {
      const [actLb, actCls] = SLOB_ACT_TAG[r.action_type] || [r.action_type, ""];
      const [stLb, stCls] = SLOB_ST_TAG[r.status] || [r.status, ""];
      let acts = "";
      if (r.action_type === "dispose") {
        acts = `<button class="btn sm ghost" onclick="openDisposalPreview(${r.id})">Xem Mẫu 03-HH</button>
          <button class="btn sm" onclick="printDisposalSlip(${r.id})">In Phiếu Hủy</button>`;
        if (r.status === "pending" && can("inv.approve")) {
          acts = `<button class="btn sm red" onclick="run(() => api('/storage/slob-decisions/${r.id}/approve', 'POST', {action:'approve'}), 'Đã duyệt xuất hủy ${esc(r.disp_no)}')">Duyệt xuất hủy</button> ` + acts;
        }
      } else {
        acts = `<span class="tag ok">Đã gửi thông báo phối hợp</span>`;
      }
      return `<tr>
        <td><b>${esc(r.disp_no)}</b><small>${dmyt(r.created_at)} · ${esc(r.created_name)}</small></td>
        <td><span class="tag ${actCls}">${actLb}</span></td>
        <td><b>${esc(r.sku)}</b>${r.batch_no ? ` · Lô ${esc(r.batch_no)}` : ""}<small>${esc(r.method || "")} — ${esc(r.reason)}</small></td>
        <td class="r"><b>${num(r.qty)} ${esc(r.unit)}</b><small>${vnd(r.total_amount)}</small></td>
        <td><span class="tag ${stCls}">${stLb}</span>${r.approved_name ? `<small>Duyệt: ${esc(r.approved_name)}</small>` : ""}</td>
        <td class="r"><div class="tools" style="justify-content:flex-end">${acts}</div></td>
      </tr>`;
    }).join("");

    const expRows = intel.slob.expiry_risks.map((e) => {
      const [qlb, qcls] = QC_TAG[e.q_status] || [e.q_status, ""];
      const decBtns = can("inv.adjust")
        ? `<div class="tools" style="justify-content:flex-end">
            <button class="btn sm ${e.left_days < 0 ? "red" : ""}" onclick="openSlobDecisionModal(${e.batch_id}, ${e.product_id}, '${e.left_days < 0 ? "dispose" : "promo_push"}')">${e.left_days < 0 ? "Lập Phiếu Hủy (03-HH)" : "Ra quyết định xử lý"}</button>
          </div>`
        : "-";
      return `<tr><td><b>${esc(e.sku)}</b> · ${esc(e.batch_no)} <span class="tag ${qcls}">${qlb}</span><small>${esc(e.name)} · ${esc(e.loc)}</small></td>
        <td class="r">${num(e.qty)}<small>${vnd(e.lot_val)}</small></td>
        <td>${dmy(e.exp)}<small>${e.left_days < 0 ? `<b style="color:var(--bad)">Quá hạn ${-e.left_days} ngày</b>` : `Còn ${e.left_days} ngày (${e.shelf_pct}%)`}</small></td>
        <td class="r"><span class="tag bad">Cần ${e.sellout_days} ngày bán</span></td>
        <td>${esc(e.action)}<small>Thu hồi ròng ước tính: ${vnd(e.net_promo)}</small></td>
        <td class="r">${decBtns}</td></tr>`;
    }).join("");

    const slobRows = intel.slob.skus.map((s) => {
      const decBtns = can("inv.adjust")
        ? `<div class="tools" style="justify-content:flex-end">
            ${s.av > 0 && s.is_slob ? `<button class="btn sm" onclick="openSlobDecisionModal(null, ${s.product_id}, 'promo_push')">Quyết định xả tồn</button>` : ""}
            <button class="btn sm ghost" onclick="openSkuPolicyModal(${s.product_id})">Chỉnh SS (${num(s.base_safety)})</button>
          </div>`
        : "-";
      return `<tr><td><b>${esc(s.sku)}</b><small>${esc(s.name)}</small></td>
        <td><span class="tag ${s.fsn.startsWith("Fast") ? "ok" : (s.fsn.startsWith("Slow") ? "warn" : "bad")}">${esc(s.fsn)}</span> <span class="tag">${esc(s.abc_xyz)}</span></td>
        <td class="r">DIO ${s.dio} ngày<small>Vòng quay ${s.turnover}×/năm</small></td>
        <td class="r">Khả dụng ${num(s.av)}<small>Mục tiêu ${num(s.target)}</small></td>
        <td class="r">${s.excess > 0 ? `<span class="tag warn">+${num(s.excess)} thùng</span><small>${vnd(s.excess_val)}</small>` : `<span class="tag ok">Không dư</span>`}</td>
        <td>${esc(s.recommendation)}</td>
        <td class="r">${decBtns}</td></tr>`;
    }).join("");

    const totExcess = intel.slob.skus.reduce((s, x) => s + x.excess_val, 0);
    bodyHtml = `<div class="callout info">
        <b>Vai trò ra quyết định của Nhóm 2 (CV5):</b> Hệ thống chỉ phân tích cảnh báo SLOB/FEFO theo ngưỡng do Nhóm 2 cấu hình, <b>không tự động hủy lô hay ép khuyến mãi</b>. Nhóm 2 trực tiếp chọn phương án cho từng lô/SKU: <b>Đẩy xả FEFO kênh phù hợp</b>, <b>Dời ra kệ mặt trước</b>, <b>Hạ định mức tồn an toàn (SS)</b> hoặc <b>Lập Phiếu Hủy Hàng (Mẫu số 03 - HH)</b> trình Quản lý kho phê duyệt.
      </div>
      <div class="kpis">
        ${kpi("Lô nguy cơ không bán kịp", intel.slob.expiry_risks.length, "Ngày bán hết FEFO > Hạn còn lại")}
        ${kpi("Giá trị tồn dư thừa", vnd(totExcess), "Available − Target (SS + cover)")}
        ${kpi("SKU chậm / đứng (S/N)", intel.slob.skus.filter((x) => !x.fsn.startsWith("Fast")).length, `Ngưỡng DIO > ${intelCfg.fast_dio} ngày`)}
        ${kpi("Quyết định / Phiếu hủy đã lập", slobDecs.length, `${pendDispCount} phiếu chờ Quản lý duyệt`)}
      </div>
      <div class="card">
        <div class="head card-head">
          <h2>Bộ ngưỡng phân tích SLOB, Vòng quay &amp; Giá trị thu hồi của Nhóm 2</h2>
          <button type="button" class="btn sm ghost" onclick="resetIntelSection('slob')">Khôi phục mặc định</button>
        </div>
        <form onsubmit="applyIntelForm(event)" class="tune-box" style="margin-top:0;margin-bottom:0">
          <div class="tune-grid">
            <label>Ngưỡng Fast-moving DIO ≤ (ngày)<input type="number" name="fast_dio" min="3" max="60" value="${intelCfg.fast_dio}"></label>
            <label>Ngưỡng Slow-moving DIO ≤ (ngày)<input type="number" name="slow_dio" min="10" max="180" value="${intelCfg.slow_dio}"></label>
            <label>Dự trữ mục tiêu Kho khô (ngày)<input type="number" name="cov_dry" min="5" max="90" value="${intelCfg.cov_dry}"></label>
            <label>Dự trữ mục tiêu Kho lạnh (ngày)<input type="number" name="cov_cold" min="2" max="45" value="${intelCfg.cov_cold}"></label>
            <label>Tỷ lệ thu hồi ròng khuyến mãi (%)<input type="number" name="promo_rec_pct" min="10" max="98" value="${intelCfg.promo_rec_pct}"></label>
            <label>Đệm an toàn trước hết hạn (ngày)<input type="number" name="exp_buf_days" min="0" max="30" value="${intelCfg.exp_buf_days}"></label>
            <div style="grid-column:span 2;display:flex;align-items:flex-end"><button class="btn sm" style="width:100%">Áp dụng ngưỡng Nhóm 2 &amp; Phân tích lại</button></div>
          </div>
        </form>
      </div>
      <div class="card">
        <div class="head card-head">
          <h2>Danh sách Quyết định xử lý SLOB &amp; Phiếu Hủy Hàng (Mẫu số 03 - HH) (${slobDecs.length})</h2>
          ${can("inv.adjust") ? `<button type="button" class="btn sm red" onclick="openBatchDisposalModal()">+ Lập Phiếu Hủy Hàng gộp (Mẫu 03 - HH)</button>` : ""}
        </div>
        ${slobDecs.length
          ? table(["Mã phiếu / Người lập", "Phương án Nhóm 2 chốt", "Lô / Mặt hàng & Lý do", "Số lượng / Giá trị*", "Trạng thái", "Biểu mẫu / Duyệt*"], decRows)
          : `<p class="note" style="margin:0">Chưa có quyết định xử lý SLOB hay Phiếu Hủy Hàng nào. Bấm nút <b>Ra quyết định xử lý</b> hoặc <b>Lập Phiếu Hủy (03-HH)</b> ở bảng dưới để thực hiện.</p>`}
      </div>
      <div class="card"><h2>Phân tích nguy cơ hết hạn theo chuỗi FEFO &amp; Quyết định xử lý lô</h2>
        ${table(["Lô hàng & QC", "SL / Giá trị*", "Hạn dùng", "Dự báo bán hết*", "Gợi ý tham khảo", "Quyết định Nhóm 2*"], expRows)}</div>
      <div class="card"><h2>Phân loại luân chuyển FSN, ABC-XYZ, Tồn dư thừa &amp; Điều chỉnh định mức</h2>
        ${table(["SKU", "FSN / ABC-XYZ", "DIO / Vòng quay*", "Tồn vs Mục tiêu*", "Tồn dư thừa*", "Gợi ý tham khảo", "Quyết định Nhóm 2*"], slobRows)}</div>`;
  }

  return `<div class="head"><div><h1>Tồn kho &amp; Điều phối Lưu trữ (Nhóm 2)</h1>
    <p class="sub">Hệ thống tính toán &amp; gợi ý phương án — Nhân sự Nhóm 2 tinh chỉnh công thức và ra quyết định cuối cùng trên cả 5 nghiệp vụ</p></div>
    ${can("inv.export") ? `<a class="btn ghost" href="/api/export/inventory.csv">${icon("download")} Xuất CSV</a>` : ""}</div>
    ${tabs}${bodyHtml}`;
}

export const page = { perm: ["inv.view"], id: "inv", name: "Tồn kho", desc: "Lô, ô kệ, dự báo, kiểm kê", icon: "inv", render };
