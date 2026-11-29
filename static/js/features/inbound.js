// Feature: Nhập hàng (Nhóm 1 Inbound: CV1–CV4) — PO/ASN, Time-slot & Dock N1–N4, Mặt bằng/QC, Tem nhãn FEFO & Nhận kho.
import { api, can, table, form, kpi, hbar, capCls, openModal, closeModal, dmy, dmyt, num, esc, STORE, toast, today } from "../core.js";
import { openScanModal } from "./vision.js";

let pos = [];
let rejs = [];
let prods = [];
let parsedPos = [];
let tab = "cv1";
let inboundMarkdownConfigured = false;
let workstationQueue = [];
let workstation = null;
let workstationSaveTimer = null;
let workstationDraftSave = Promise.resolve();
let workstationSaveState = "Saved";
let kvisMode = localStorage.getItem("stockops.inbound.kvisMode") || "compact";

function ensureInboundMarkdownLibraries() {
  const libs = [
    ["marked", "/vendor/marked.umd.js"],
    ["DOMPurify", "/vendor/purify.min.js"],
    ["hljs", "/vendor/highlight.min.js"],
  ];
  return Promise.all(libs.map(([name, src]) => {
    if (window[name]) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = src;
      script.onload = () => window[name] ? resolve() : reject(new Error(`Không khởi tạo được ${name}`));
      script.onerror = () => reject(new Error(`Không tải được ${name}`));
      document.head.appendChild(script);
    });
  }));
}

function renderInboundMarkdown(output, markdown) {
  const { marked, DOMPurify, hljs } = window;
  if (!marked || !DOMPurify) { output.textContent = markdown; return; }
  if (!inboundMarkdownConfigured) {
    marked.use({ gfm: true, breaks: true, renderer: {
      code({ text, lang }) {
        const language = (lang || "").split(/\s+/)[0].replace(/[^\w+-]/g, "");
        const highlighter = hljs;
        const html = language && highlighter?.getLanguage(language)
          ? highlighter.highlight(text, { language }).value
          : highlighter ? highlighter.highlightAuto(text).value : esc(text);
        return `<pre><code class="hljs${language ? ` language-${language}` : ""}">${html}</code></pre>`;
      },
    }});
    inboundMarkdownConfigured = true;
  }
  output.innerHTML = DOMPurify.sanitize(marked.parse(markdown));
}

// Trả về tab tiếp theo cần làm cho PO, dựa vào plan_status
function nextTab(o) {
  if (o.status !== "pending") return null;
  if (o.plan_status === "draft") return "cv2"; // sau khi validate → xếp lịch
  if (o.plan_status === "validated") return "cv2";
  if (o.plan_status === "scheduled") return "cv3";
  if (o.plan_status === "ready_area") return "cv4";
  if (o.plan_status === "arrived") return "cv4";
  return null;
}

// Nút "→ Bước N" nhảy thẳng sang tab và cuộn tới dòng PO đó
function nextBtn(o) {
  const nt = nextTab(o);
  if (!nt) return "";
  const labels = { cv2: "→ Bước 2: Xếp lịch", cv3: "→ Bước 3: Mặt bằng", cv4: "→ Bước 4: Nhận kho" };
  return `<button class="btn sm info" title="Chuyển sang bước tiếp theo cho ${esc(o.po_no)}" onclick="inbGoNext(${o.id},'${nt}')">${labels[nt]}</button>`;
}

// Chuyển tab và cuộn/highlight dòng PO đích
function inbGoNext(id, t) {
  tab = t;
  window.route();
  // Sau khi render xong, cuộn tới hàng và highlight nhẹ
  setTimeout(() => {
    const row = document.querySelector(`[data-poid="${id}"]`);
    if (row) {
      row.scrollIntoView({ behavior: "smooth", block: "center" });
      row.classList.add("highlight-row");
      setTimeout(() => row.classList.remove("highlight-row"), 2000);
    }
  }, 120);
}

async function inbRefreshKvis() {
  const btn = document.getElementById("inbRefreshKvisBtn");
  if (btn?.disabled) return;
  if (btn) { btn.disabled = true; btn.textContent = "Đang phân tích…"; }
  try {
    await api("/ai/recommendations/refresh", "POST", {});
    window.route();
  } catch (e) { toast(e.message, false); }
  finally { if (btn) { btn.disabled = false; btn.textContent = "Analyze Again"; } }
}

async function inbRecDecision(id, decision) {
  try {
    const out = await api(`/ai/recommendations/${id}/decision`, "POST", { decision });
    toast(`Đề xuất ${out.recommendation_id}: ${decision}`);
    window.route();
  } catch (e) { toast(e.message, false); }
}

async function inbAskKvis() {
  const input = document.getElementById("inbKvisQuestion"), output = document.getElementById("inbKvisReply");
  const preview = document.getElementById("inbKvisAskedQuestion");
  const button = document.getElementById("inbKvisSendBtn");
  if (!input?.value.trim() || !output) return;
  const question = input.value.trim();
  if (preview) { preview.textContent = question; preview.hidden = false; }
  output.textContent = "Kvis đang phân tích…";
  if (button) { button.disabled = true; button.textContent = "Đang gửi…"; }
  try {
    await ensureInboundMarkdownLibraries();
    const answer = await api("/ai/assistant", "POST", { text: question });
    const markdown = answer.reply_markdown || answer.reply || "";
    renderInboundMarkdown(output, markdown);
  } catch (e) { output.textContent = e.message; }
  finally { if (button) { button.disabled = false; button.textContent = "Gửi câu hỏi"; } }
}

function wsKvisKey(poId) { return `stockops.inbound.kvis.${poId}`; }

function wsKvisHistory(poId) {
  try {
    const history = JSON.parse(localStorage.getItem(wsKvisKey(poId)) || "[]");
    return Array.isArray(history) ? history.filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string") : [];
  } catch (_) { return []; }
}

function wsSaveKvisHistory(poId, history) {
  localStorage.setItem(wsKvisKey(poId), JSON.stringify(history.slice(-20)));
}

function wsKvisPlain(text) {
  return String(text || "").replace(/[`*_#>\[\]]/g, "").replace(/\s+/g, " ").trim();
}

function wsKvisSummary(poId) {
  const last = wsKvisHistory(poId).filter((m) => m.role === "assistant").pop();
  return last ? wsKvisPlain(last.content).slice(0, 220) : "Chưa có hội thoại cho PO này.";
}

async function wsRenderKvisMessages() {
  const nodes = document.querySelectorAll("[data-kvis-message]");
  if (!nodes.length) return;
  try { await ensureInboundMarkdownLibraries(); } catch (_) { return; }
  nodes.forEach((node) => {
    if (node.dataset.kvisRole === "assistant") renderInboundMarkdown(node, node.dataset.kvisContent || "");
  });
}

function wsToggleKvis() {
  kvisMode = kvisMode === "expanded" ? "compact" : "expanded";
  localStorage.setItem("stockops.inbound.kvisMode", kvisMode);
  window.route();
}

const STEP_ORDER = ["draft", "validated", "scheduled", "ready_area", "arrived", "received"];
const STEP_LABEL = {
  draft: "1. Chờ duyệt ASN", validated: "2. Sẵn sàng xếp lịch", scheduled: "3. Đã chốt Dock",
  ready_area: "4. Sẵn sàng mặt bằng", arrived: "5. Xe đã cập bến", received: "Đã nhập kho", rejected: "Từ chối tại Dock",
};
const INB_SLOTS = ["07:30-08:30", "08:30-09:30", "09:30-10:30", "10:30-11:30", "13:30-14:30", "14:30-15:30", "15:30-16:30"];

function stepPills(cur) {
  const idx = STEP_ORDER.indexOf(cur || "draft");
  return `<div class="step-pills">${STEP_ORDER.slice(0, 5).map((k, i) =>
    `<span class="step-pill ${i < idx ? "done" : (i === idx ? "cur" : "")}">${STEP_LABEL[k]}</span>`).join("")}</div>`;
}

function prioTag(o) {
  return o.priority === "urgent"
    ? `<span class="tag bad">Cờ Đỏ · Khẩn</span>`
    : `<span class="tag ok">Cờ Xanh · Chuẩn</span>`;
}

// In Phiếu kiểm đếm (Tally Sheet) & Tem nhãn tạm chuẩn FEFO
function poPrint(id) {
  const o = pos.find((x) => x.id === id);
  if (!o) return;
  const pl = o.pre_label;
  const w = window.open("", "_blank", "width=820,height=700");
  if (!w) return toast("Trình duyệt đang chặn cửa sổ in — hãy cho phép popup", false);
  w.document.write(`<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><title>Phiếu kiểm đếm & Tem ${esc(o.po_no)}</title>
    <style>body{font-family:"Segoe UI",sans-serif;padding:24px;color:#171717;line-height:1.5}
    h1{margin:0 0 4px;font-size:20px}table{width:100%;border-collapse:collapse;margin:14px 0}
    th,td{border:1px solid #bbb;padding:8px;text-align:left;font-size:13px}
    .lbl{border:2px dashed #333;padding:14px;border-radius:8px;margin-top:18px;background:#fafafa}
    .bdg{display:inline-block;padding:2px 8px;border:1px solid #333;border-radius:4px;margin-right:6px;font-size:12px;font-weight:600}
    @media print{.noprint{display:none}}</style></head><body>
    <div style="display:flex;justify-content:space-between;align-items:center">
      <div><h1>PHIẾU KIỂM ĐẾM NHẬP KHO (TALLY SHEET)</h1><div>Mã PO: <b>${esc(o.po_no)}</b> · ASN: <b>${esc(o.asn_no || "-")}</b> · Thẻ cổng: <b>${esc(o.gate_pass || "Chưa cấp")}</b></div></div>
      <button class="noprint" onclick="window.print()" style="padding:8px 16px;cursor:pointer">In biểu mẫu</button>
    </div>
    <table><tr><th>SKU</th><th>Sản phẩm</th><th>NCC</th><th>SL đặt</th><th>Dock / Khung giờ</th><th>Biển số xe</th></tr>
      <tr><td><b>${esc(o.sku)}</b></td><td>${esc(o.name)}</td><td>${esc(o.supplier)}</td><td>${num(o.qty)} ${esc(o.unit)}</td>
      <td>${esc(o.dock || "-")} · ${esc(o.slot_time || "-")}</td><td>${esc(o.plate || "-")}</td></tr></table>
    <h3>Checklist kiểm tra tại Dock</h3><ul>${pl.checklist.map((c) => `<li>☐ ${esc(c)}</li>`).join("")}</ul>
    <div class="lbl"><div style="font-size:12px;color:#555">TEM NHÃN TẠM ĐỊNH DANH FEFO (DÁN LÊN PALLET / THÙNG)</div>
      <div style="font-size:22px;font-weight:700;margin:6px 0;font-family:monospace">${esc(pl.batch_id)}</div>
      <div><b>${esc(o.sku)}</b> — ${esc(o.name)} | SL: <b>${num(o.qty)} ${esc(o.unit)}</b> | HSD dự kiến: <b>${o.asn_exp ? dmy(o.asn_exp) : "Điền thực tế"}</b></div>
      <div style="margin-top:8px">${pl.badges.map((b) => `<span class="bdg">${esc(b)}</span>`).join("") || `<span class="bdg">Hàng tiêu chuẩn</span>`}</div>
    </div></body></html>`);
  w.document.close();
}

function inbTab(t) { tab = t; window.route(); }

function poFillSample() {
  const d1 = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
  const expCold = new Date(Date.now() + 28 * 864e5).toISOString().slice(0, 10);
  const expFrz = new Date(Date.now() + 110 * 864e5).toISOString().slice(0, 10);
  const el = document.getElementById("rawPo");
  if (el) {
    el.value = [
      "Sản phẩm, Số lượng, Ngày đến, Mã ASN, Đơn vị tính, HSD dự kiến, Cần QC",
      `Sữa tươi tiệt trùng 1L, 120, ${d1}, ASN-2501, thùng, ${expCold}, Có`,
      `Mì gói tôm chua cay, 250, ${d1}, , lốc, , Không`,
      `SKU-005, 80, ${d1}, ASN-2503, thùng, ${expFrz}, Có`,
    ].join("\n");
  }
}

function poDownloadTemplate() {
  const d1 = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
  const exp1 = new Date(Date.now() + 28 * 864e5).toISOString().slice(0, 10);
  const exp2 = new Date(Date.now() + 180 * 864e5).toISOString().slice(0, 10);
  const csv = "\ufeff" + [
    "Sản phẩm / Mã SKU,Số lượng,Ngày đến (YYYY-MM-DD),Mã ASN,Đơn vị tính,HSD dự kiến,Cần kiểm QC (Có/Không)",
    `Sữa tươi tiệt trùng 1L,120,${d1},ASN-2501,thùng,${exp1},Có`,
    `SKU-001,200,${d1},ASN-2502,thùng,${exp2},Không`,
  ].join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  a.download = "mau-nhap-PO-StockOps.csv";
  a.click();
}

function poRenderParsed(items) {
  parsedPos = items || [];
  const okCount = parsedPos.filter((r) => r.ok).length;
  const out = document.getElementById("poParseOut");
  if (!out) return;
  out.innerHTML = table(
    ["SKU chuẩn hóa", "SL / UOM*", "ETA & Ưu tiên", "ASN / HSD / QC", "Cảnh báo kiểm tra"],
    parsedPos.map((r) => `<tr style="${r.confidence === "low" || !r.ok ? "background:#fffbeb" : ""}">
      <td><b>${esc(r.sku)}</b><small>${esc(r.product_name || r.raw)}</small></td>
      <td class="r"><b>${num(r.qty)}</b><small>${esc(r.asn_uom || "thùng")}</small></td>
      <td>${r.eta ? dmy(r.eta) : "-"}<br>${r.priority === "urgent" ? `<span class="tag bad">Cờ Đỏ</span>` : `<span class="tag ok">Cờ Xanh</span>`}</td>
      <td>${esc(r.asn_no || "Thiếu ASN")}<small>HSD: ${r.asn_exp ? dmy(r.asn_exp) : "Chưa có"}${r.need_qc ? " · ⚠ QC" : ""}</small></td>
      <td>${r.ok ? `<span class="tag ok">Sẵn sàng tạo PO</span>` : `<span class="tag bad">Bị chặn</span>`}
        ${r.confidence === "low" && r.ok ? ` <span class="tag warn">Cần rà soát</span>` : ""}
        ${r.warn ? `<small>${esc(r.warn)}</small>` : ""}</td></tr>`).join(""),
  );
  const btn = document.getElementById("btnSavePoParsed");
  if (btn) {
    btn.style.display = okCount ? "inline-flex" : "none";
    btn.textContent = `Xác nhận tạo ${okCount} đơn PO`;
  }
}

async function poRunParse(fileObj = null) {
  try {
    let res;
    if (fileObj) {
      const fd = new FormData();
      fd.append("file", fileObj);
      res = await api("/pos/parse", "POST", fd);
    } else {
      const txt = document.getElementById("rawPo").value;
      res = await api("/pos/parse", "POST", { text: txt });
    }
    poRenderParsed(res.items);
  } catch (x) { toast(x.message, false); }
}

async function poSaveParsed() {
  const valid = parsedPos.filter((r) => r.ok);
  let ok = 0;
  for (const r of valid) {
    try {
      await api("/pos", "POST", {
        product_id: r.product_id, qty: r.qty, eta: r.eta,
        asn_no: r.asn_no, asn_uom: r.asn_uom, asn_exp: r.asn_exp, need_qc: r.need_qc,
      });
      ok++;
    } catch (x) { toast(x.message, false); }
  }
  closeModal();
  toast(`Đã tạo thành công ${ok}/${valid.length} đơn PO từ file`);
  window.route();
}

// Modal Tạo PO 2 chế độ: Nhập tay & Upload file Excel (.xlsx) / CSV (bóc tách tự động)
// pre: điền sẵn khi mở từ quét nhãn (CV): {pid, qty}
async function poAdd(mode = "manual", pre = {}) {
  if (!prods.length) prods = await api("/products");
  const pOpts = prods.map((p) => `<option value="${p.id}"${p.id === pre.pid ? " selected" : ""}>${esc(p.sku)} · ${esc(p.name)} (${STORE[p.storage]})</option>`).join("");
  const d1 = new Date(Date.now() + 864e5).toISOString().slice(0, 10);

  openModal(`<h2>Tạo đơn mua hàng (PO) — Nhập tay hoặc Upload Excel</h2>
    <div class="tabs" style="margin-top:8px">
      <button class="${mode === "manual" ? "on" : ""}" onclick="poAdd('manual')">Nhập tay từng đơn</button>
      <button class="${mode === "upload" ? "on" : ""}" onclick="poAdd('upload')">Upload file Excel / CSV (Bóc tách tự động)</button>
    </div>
    ${mode === "manual" ? `<form id="poManF">
      <label>Sản phẩm<select name="product_id">${pOpts}</select></label>
      <label>Số lượng đặt (thùng)<input name="qty" type="number" min="1" value="${Number(pre.qty) || 100}" required></label>
      <label>Ngày dự kiến đến (ETA)<input name="eta" type="date" value="${d1}"></label>
      <label>Mã ASN từ NCC (để trống nếu chưa có để hệ thống nhắc ở CV1)<input name="asn_no" placeholder="vd ASN-2501"></label>
      <label>Đơn vị tính trên ASN<input name="asn_uom" value="thùng"></label>
      <label>Hạn sử dụng dự kiến (ASN)<input name="asn_exp" type="date"></label>
      <label>Cần giữ tạm kiểm tra chất lượng (QC) trước khi bán?
        <select name="need_qc"><option value="0">Không (SKU có QC=Có trong danh mục vẫn tự bật)</option><option value="1">Có — giữ chỗ khu cách ly QC (Khu 8)</option></select></label>
      <div class="acts"><button type="button" class="btn ghost" onclick="closeModal()">Hủy</button><button class="btn">Tạo PO</button></div>
    </form>` : `<div>
      <div class="tools" style="margin-bottom:8px">
        <input type="file" id="poFile" accept=".xlsx,.csv,.txt" style="flex:1">
        <button type="button" class="btn sm ghost" onclick="poDownloadTemplate()">Tải mẫu Excel (.csv)</button>
        <button type="button" class="btn sm ghost" onclick="poFillSample()">Nạp đơn mẫu demo</button>
      </div>
      <label>Hoặc dán trực tiếp nội dung từ Excel/CSV (Sản phẩm/SKU, Số lượng, Ngày đến, Mã ASN, ĐVT, HSD, Cần QC)
        <textarea id="rawPo" rows="4" placeholder="Sữa tươi tiệt trùng 1L, 120, ${d1}, ASN-2501, thùng, 2026-12-25, Có"></textarea></label>
      <div class="tools"><button type="button" class="btn sm" onclick="poRunParse()">Bóc tách & Kiểm tra sức chứa</button></div>
      <div id="poParseOut" style="margin-top:12px"></div>
      <div class="acts"><button type="button" class="btn ghost" onclick="closeModal()">Đóng</button>
        <button type="button" class="btn ok" id="btnSavePoParsed" style="display:none" onclick="poSaveParsed()">Xác nhận tạo PO</button></div>
    </div>`}`);
  document.querySelector("#modal .box").classList.add("wide");

  if (mode === "manual") {
    document.getElementById("poManF").onsubmit = async (e) => {
      e.preventDefault();
      try {
        const v = Object.fromEntries(new FormData(e.target));
        await api("/pos", "POST", { ...v, need_qc: v.need_qc === "1" });
        closeModal(); toast("Đã tạo PO mới"); window.route();
      } catch (x) { toast(x.message, false); }
    };
  } else {
    document.getElementById("poFile").onchange = async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      if (f.name.toLowerCase().endsWith(".xlsx")) {
        toast(`Đang đọc file Excel ${f.name}...`);
        await poRunParse(f);
      } else {
        document.getElementById("rawPo").value = await f.text();
        await poRunParse();
      }
    };
  }
}

function poAsnEdit(id) {
  const o = pos.find((x) => x.id === id);
  form("Bổ sung / Chuẩn hóa chứng từ ASN — " + o.po_no, [
    { k: "asn_no", label: "Mã ASN từ nhà cung cấp", val: o.asn_no || ("ASN-" + Date.now().toString().slice(-4)) },
    { k: "asn_uom", label: "Đơn vị tính chuẩn hóa (PO yêu cầu: " + o.unit + ")", val: o.unit },
    { k: "asn_batch", label: "Mã lô sản xuất (NCC)", val: o.asn_batch || o.pre_label.batch_id, opt: 1 },
    { k: "asn_exp", label: "Hạn sử dụng dự kiến", type: "date", val: o.asn_exp || "" },
    { k: "need_qc", label: "Yêu cầu kiểm định QC (Khu cách ly)", opts: [["0", "Không"], ["1", "Có — giữ chỗ Khu 8 (Quarantine)"]] },
  ], (v) => api(`/pos/${id}/asn`, "POST", v), "Lưu ASN");
}

function poPickOpt(id, idx) {
  const o = pos.find((x) => x.id === id);
  const p = o?.dock_opts?.[idx];
  if (!p) return;
  document.getElementById("sDock").value = p.dock;
  document.getElementById("sSlot").value = p.slot;
  document.getElementById("sWrk").value = p.workers;
  document.getElementById("sMin").value = p.est_min;
  document.getElementById("sFk").value = p.forklift;
}

function poScheduleModal(id) {
  const o = pos.find((x) => x.id === id);
  const opt0 = o.dock_opts[0] || { dock: "N1", slot: INB_SLOTS[0], est_min: 45, workers: 2, forklift: "Xe nâng tiêu chuẩn" };
  const optsHtml = o.dock_opts.map((p, i) => `<li><b>Phương án ${i + 1}:</b> Cửa <span class="loc">${p.dock}</span> · Khung <b>${p.slot}</b> · ~${p.est_min} phút · ${p.workers} người · ${esc(p.forklift)}
    <small>${esc(p.reason)}</small>
    <button type="button" class="btn sm ghost" style="margin-top:6px" onclick="poPickOpt(${id}, ${i})">Chọn phương án này</button></li>`).join("");
  openModal(`<h2>CV2: Điều phối Time-slot & Nguồn lực (${esc(o.po_no)})</h2>
    <div class="callout info"><b>Gợi ý sắp xếp tối ưu theo luồng chữ U:</b><ul class="list" style="margin-top:8px">${optsHtml || "<li>Chọn khung giờ trống bên dưới</li>"}</ul></div>
    <form id="schF">
      <label>Cửa nhập (N1–N2 gần kho lạnh, N3–N4 kho khô/mỹ phẩm)<select id="sDock" name="dock">${["N1", "N2", "N3", "N4"].map((d) => `<option value="${d}" ${d === (o.dock || opt0.dock) ? "selected" : ""}>Cửa ${d}</option>`).join("")}</select></label>
      <label>Khung giờ tiếp nhận (Time-slot)<select id="sSlot" name="slot_time">${INB_SLOTS.map((s) => `<option value="${s}" ${s === (o.slot_time || opt0.slot) ? "selected" : ""}>${s}</option>`).join("")}</select></label>
      <label>Thời lượng dỡ dự kiến (phút)<input id="sMin" name="est_min" type="number" value="${o.est_min || opt0.est_min}" required></label>
      <label>Số nhân sự bốc xếp<input id="sWrk" name="workers" type="number" value="${o.workers || opt0.workers}" required></label>
      <label>Thiết bị xe nâng<input id="sFk" name="forklift" value="${esc(o.forklift || opt0.forklift)}" required></label>
      <div class="acts"><button type="button" class="btn ghost" onclick="closeModal()">Hủy</button><button class="btn">Xác nhận Time-slot</button></div>
    </form>`);
  document.getElementById("schF").onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api(`/pos/${id}/schedule`, "POST", Object.fromEntries(new FormData(e.target)));
      closeModal(); toast("Đã chốt lịch Dock & thông báo tổ Lưu kho"); window.route();
    } catch (x) { toast(x.message, false); }
  };
}

function poArrive(id) {
  const o = pos.find((x) => x.id === id);
  form("Cấp thẻ an toàn cổng & Xe cập bến (" + o.po_no + ")", [
    { k: "plate", label: "Biển số xe giao hàng", val: o.plate || "51D-778.90" },
    { k: "driver", label: "Tên tài xế", val: o.driver || "Nguyễn Văn Minh" },
    { k: "pre_batch", label: "Mã lô chuẩn FEFO (dán tem tạm)", val: o.pre_label.batch_id },
  ], (v) => api(`/pos/${id}/arrive`, "POST", v), "Cấp thẻ & Cập bến");
}

// In Biên bản Từ chối & Hoàn trả hàng cho NCC ngay tại cửa nhập (Dock Rejection / RTV)
function poPrintReject(rid) {
  const r = rejs.find((x) => x.id === rid);
  if (!r) return;
  const w = window.open("", "_blank", "width=820,height=720");
  if (!w) return toast("Trình duyệt đang chặn cửa sổ in — hãy cho phép popup", false);
  const kindTxt = r.kind === "full" ? "TỪ CHỐI TOÀN BỘ CHUYẾN XE TẠI DOCK" : "HOÀN TRẢ 1 PHẦN HÀNG LỖI NGAY TẠI DOCK";
  w.document.write(`<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><title>Biên bản trả hàng NCC ${esc(r.rej_no)}</title>
    <style>body{font-family:"Segoe UI",sans-serif;padding:28px;color:#171717;line-height:1.55}
    h1{margin:0 0 4px;font-size:19px}table{width:100%;border-collapse:collapse;margin:14px 0}
    th,td{border:1px solid #bbb;padding:8px;text-align:left;font-size:13px}
    .sign{display:grid;grid-template-columns:1fr 1fr;gap:32px;margin-top:36px;text-align:center}
    .sig-box{height:76px;border-bottom:1px dashed #888;margin:12px 24px 6px}
    @media print{.noprint{display:none}}</style></head><body>
    <div style="display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #222;padding-bottom:12px">
      <div><h1>BIÊN BẢN TỪ CHỐI & HOÀN TRẢ HÀNG TẠI DOCK (RTV)</h1>
        <div>Số biên bản: <b>${esc(r.rej_no)}</b> · Loại: <b>${kindTxt}</b></div>
        <div>Thời điểm lập: <b>${dmyt(r.created_at)}</b> · Cửa nhập: <b>${esc(r.dock || "Dock")}</b></div></div>
      <button class="noprint" onclick="window.print()" style="padding:8px 16px;cursor:pointer">In / Lưu PDF</button>
    </div>
    <table>
      <tr><th>Mã PO</th><th>Nhà cung cấp</th><th>Biển số xe</th><th>Tài xế giao hàng</th></tr>
      <tr><td><b>${esc(r.po_no)}</b></td><td>${esc(r.supplier || "-")}</td><td>${esc(r.plate || "-")}</td><td>${esc(r.driver || "-")}</td></tr>
    </table>
    <table>
      <tr><th>SKU</th><th>Sản phẩm</th><th>SL từ chối trả về</th><th>SL đạt nhập kho</th><th>Nhiệt độ đo tại thùng xe</th></tr>
      <tr><td><b>${esc(r.sku)}</b></td><td>${esc(r.product_name)}</td><td><b style="color:#b92b2b">${num(r.qty_rejected)} thùng</b></td>
        <td>${num(r.qty_accepted)} thùng</td><td>${r.measured_temp != null ? `<b>${r.measured_temp}°C</b>` : "Không áp dụng"}</td></tr>
    </table>
    <div style="border:1px solid #b92b2b;background:#fbe5e4;padding:12px;border-radius:6px">
      <b>Lý do từ chối tại hiện trường (trước khi nhập kho):</b> ${esc(r.reason)}
    </div>
    <p style="font-size:13px;margin-top:12px">Hai bên xác nhận số lượng hàng bị từ chối nêu trên chưa ký nhập tồn kho và đã được bàn giao lại cho tài xế/nhà cung cấp chở về ngay tại cửa nhập.</p>
    <div class="sign">
      <div><b>ĐẠI DIỆN KHO (INBOUND)</b><div class="sig-box"></div><small>Người lập: ${esc(r.created_by)}</small></div>
      <div><b>TÀI XẾ / ĐẠI DIỆN NCC</b><div class="sig-box"></div><small>Xác nhận nhận lại đủ ${num(r.qty_rejected)} thùng chở về</small></div>
    </div></body></html>`);
  w.document.close();
}

function poExport(id) {
  const o = pos.find((x) => x.id === id);
  if (!o) return toast("Chưa tải được thông tin PO", false);
  const fields = [
    ["PO", o.po_no], ["SKU", o.sku], ["Sản phẩm", o.name], ["Nhà cung cấp", o.supplier],
    ["Số lượng", o.qty], ["Đã nhận", o.recv], ["ETA", o.eta], ["Trạng thái", o.status],
    ["Workflow", o.plan_status], ["ASN", o.asn_no || ""], ["HSD ASN", o.asn_exp || ""],
    ["Dock", o.dock || ""], ["Time-slot", o.slot_time || ""], ["QC", o.need_qc ? "Có" : "Không"],
  ];
  const csv = "\ufeff" + fields.map(([k, v]) => `${k},"${String(v ?? "").replaceAll('"', '""')}"`).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  a.download = `${o.po_no || "PO"}-thong-tin-inbound.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
  toast(`Đã xuất thông tin ${o.po_no}`);
}

function poRejectModal(id) {
  const o = pos.find((x) => x.id === id);
  const cold = o.storage === "chilled" || o.storage === "frozen";
  const tempHint = o.storage === "frozen" ? "Chuẩn đông lạnh ≤ -18°C" : (o.storage === "chilled" ? "Chuẩn hàng mát 2–8°C" : "Không bắt buộc với hàng khô");
  form(`Từ chối toàn bộ tại Dock — ${o.po_no} (${num(o.qty)} thùng)`, [
    { k: "reason", label: "Lý do từ chối ngay tại cửa nhập", opts: [
      ["Nhiệt độ thùng xe vượt ngưỡng bảo quản", "Nhiệt độ thùng xe vượt ngưỡng bảo quản"],
      ["Hàng hết hạn hoặc dưới chuẩn % HSD nhập kho", "Hàng hết hạn hoặc dưới chuẩn % HSD nhập kho"],
      ["Bao bì móp méo, rách vỡ hoặc ẩm ướt diện rộng", "Bao bì móp méo, rách vỡ hoặc ẩm ướt diện rộng"],
      ["Sai mã SKU / sai quy cách so với PO", "Sai mã SKU / sai quy cách so với PO"],
      ["Không có chứng từ an toàn / nhiễm mùi lạ", "Không có chứng từ an toàn / nhiễm mùi lạ"],
    ] },
    { k: "measured_temp", label: `Nhiệt độ đo thực tế tại thùng xe °C (${tempHint})`, val: cold ? (o.storage === "frozen" ? "-5" : "12") : "", opt: 1 },
    { k: "plate", label: "Biển số xe giao hàng", val: o.plate || "51D-778.90", opt: 1 },
    { k: "driver", label: "Tên tài xế ký nhận chở về", val: o.driver || "Nguyễn Văn Minh", opt: 1 },
    { k: "note", label: "Ghi chú chi tiết hiện trường", opt: 1 },
  ], (v) => api(`/pos/${id}/reject`, "POST", v), "Lập biên bản Từ chối tại Dock");
}

// pre: số lô, hạn dùng, số lượng đọc được từ ảnh nhãn (CV), nếu có
function poRecv(id, pre = {}) {
  const o = pos.find((x) => x.id === id);
  const cold = o.storage === "chilled" || o.storage === "frozen";
  form("Nhận hàng vào kho — " + o.po_no, [
    { k: "batch_no", label: "Số lô (Batch FEFO)", val: pre.batch_no || o.pre_batch || o.pre_label.batch_id },
    { k: "exp", label: "Hạn sử dụng thực tế", type: "date", val: pre.exp || o.asn_exp || today() },
    ...(cold ? [{ k: "measured_temp", label: `Nhiệt độ đo tại thùng xe °C (${o.storage === "frozen" ? "yêu cầu ≤ -18°C" : "yêu cầu 2–8°C"})`, val: o.storage === "frozen" ? "-19" : "5", opt: 1 }] : []),
    { k: "qty", label: "Số lượng đạt (thùng — cộng tồn kho)", type: "number", val: pre.qty || o.qty },
    { k: "loc", label: o.slot_hint ? `Ô kệ cất hàng — gợi ý ${o.slot_hint.spot}: ${o.slot_hint.reasons.join("; ")}` : "Ô kệ cất hàng (bỏ trống = tự chọn ô trống)",
      val: o.slot_hint ? o.slot_hint.loc : "", opt: 1 },
    { k: "dmg", label: "Số lượng hỏng/móp trả NCC ngay tại Dock (tự lập biên bản RTV)", type: "number", val: 0 },
    { k: "dmg_reason", label: "Lý do trả phần hàng hỏng (nếu SL hỏng > 0)", val: "Thùng móp vỡ lúc dỡ hàng — trả tài xế chở về tại Dock", opt: 1 },
  ], (v) => api(`/pos/${id}/receive`, "POST", v), o.need_qc ? "Nhập vào khu cách ly QC" : "Xác nhận nhập kho");
}

// Quét ảnh nhãn thùng hoặc phiếu nhập -> tự tìm PO đang chờ của SKU đó và mở form điền sẵn (nhánh vision)
function poScan() {
  openScanModal((res) => {
    const p = res.product;
    const x = res.extracted || {};
    if (!p) return toast("Chưa khớp được SKU chính xác từ ảnh — hãy thử chụp rõ hơn", false);
    const pending = pos.filter((o) => o.status === "pending" && o.product_id === p.id);
    const exactPo = x.po_no ? pending.find((o) => o.po_no.toUpperCase() === x.po_no.toUpperCase()) : null;
    const target = exactPo || pending[0];
    if (target && can("po.receive")) {
      toast(`Đã nhận diện ${p.sku} — mở nhận hàng ${target.po_no}`);
      return poRecv(target.id, x);
    }
    if (can("po.create")) {
      toast(`${p.sku} chưa có PO chờ nhận — mở tạo PO mới`);
      return poAdd("manual", { pid: p.id, qty: x.qty });
    }
    toast(`Đã nhận diện ${p.sku} — ${p.name} (không có PO đang chờ)`);
  });
}

function dockGantt(pend) {
  const docks = [["N1", "Cửa N1 (Lạnh)"], ["N2", "Cửa N2 (Lạnh)"], ["N3", "Cửa N3 (Khô)"], ["N4", "Cửa N4 (Khô)"]];
  return `<div class="gantt">${docks.map(([dk, lb]) => {
    const items = pend.filter((o) => o.dock === dk && o.slot_time);
    const blks = items.map((o) => {
      const i = Math.max(0, INB_SLOTS.indexOf(o.slot_time));
      const left = (i / INB_SLOTS.length) * 100;
      const w = (1 / INB_SLOTS.length) * 96;
      const cold = o.storage === "chilled" || o.storage === "frozen";
      return `<div class="gantt-blk ${cold ? "cold" : ""} ${o.priority === "urgent" ? "sla" : ""}" style="left:${left}%;width:${w}%" title="${esc(o.po_no)} · ${esc(o.slot_time)}">
        <b>${esc(o.po_no)}</b> ${esc(o.slot_time)}<br>${esc(o.sku)} (${num(o.qty)})</div>`;
    }).join("");
    return `<div class="gantt-row"><b>${lb}</b><div class="gantt-track">${blks || `<span style="padding:10px;display:inline-block;color:var(--muted);font-size:.75rem">Trống lịch</span>`}</div></div>`;
  }).join("")}</div>`;
}

async function legacyRender() {
  const [posRes, rejRes, aiRes, recRes] = await Promise.allSettled([
    api("/pos"), api("/pos/rejections"), api("/ai/inbound/analysis"), api("/ai/recommendations"),
  ]);
  if (posRes.status === "rejected") throw posRes.reason;
  pos = posRes.value;
  rejs = rejRes.status === "fulfilled" ? rejRes.value : [];
  const analysis = aiRes.status === "fulfilled" ? aiRes.value : null;
  const recommendations = recRes.status === "fulfilled" ? recRes.value.items : [];
  const recommendationError = recRes.status === "rejected" ? recRes.reason?.message : "";
  const pend = pos.filter((o) => o.status === "pending");
  const hasAsn = pend.filter((o) => o.asn_no).length;
  const pctAsn = pend.length ? Math.round(hasAsn / pend.length * 100) : 100;
  const urg = pend.filter((o) => o.priority === "urgent").length;
  const sched = pend.filter((o) => o.dock && o.slot_time).length;
  const arrived = pend.filter((o) => o.plan_status === "arrived").length;

  const tabs = `<div class="tabs">
    <button class="${tab === "cv1" ? "on" : ""}" onclick="inbTab('cv1')">1. Rà soát chứng từ (${pend.length})</button>
    <button class="${tab === "cv2" ? "on" : ""}" onclick="inbTab('cv2')">2. Xếp lịch xe vào cửa</button>
    <button class="${tab === "cv3" ? "on" : ""}" onclick="inbTab('cv3')">3. Chuẩn bị mặt bằng</button>
    <button class="${tab === "cv4" ? "on" : ""}" onclick="inbTab('cv4')">4. Nhận hàng & trả hàng lỗi (${rejs.length})</button>
  </div>`;

  let content = "";
  if (tab === "cv1") {
    const body = pos.map((o) => {
      const warnHtml = o.status === "pending" && o.ai_issues.length
        ? `<div class="callout warn" style="margin:6px 0 0;padding:6px 10px;font-size:.8rem"><b>Phát hiện thiếu/lệch:</b> ${o.ai_issues.map(esc).join(" · ")}</div>`
        : (o.status === "pending" ? `<small style="color:var(--ok)">✓ Chứng từ PO/ASN hợp lệ, khớp UOM</small>`
          : (o.status === "rejected" ? `<small style="color:var(--bad)"><b>Từ chối tại Dock:</b> ${esc(o.reject_reason || "")}</small>` : ""));
      let acts = "";
      if (o.status === "pending" && can("po.receive")) {
        acts = `<button class="btn sm ghost" onclick="poAsnEdit(${o.id})">Sửa ASN</button>`;
        if (o.plan_status === "draft") {
          acts += ` <button class="btn sm" ${o.ai_issues.length ? "disabled title='Cần bổ sung ASN/UOM trước'" : ""} onclick="run(() => api('/pos/${o.id}/validate', 'POST'), 'Đã khóa chứng từ — Sẵn sàng xếp lịch')">Xác nhận PO hợp lệ</button>`;
        }
      } else if (o.rejections && o.rejections.length) {
        acts = `<button class="btn sm ghost" onclick="poPrintReject(${o.rejections[0].id})">In biên bản ${esc(o.rejections[0].rej_no)}</button>`;
      }
      const stBadge = o.status === "pending"
        ? `<span class="tag info">${STEP_LABEL[o.plan_status] || o.plan_status}</span>`
        : (o.status === "rejected"
          ? `<span class="tag bad">Từ chối tại Dock (${num(o.dmg)})</span>`
          : `<span class="tag ok">Đã nhận ${num(o.recv)}</span>${o.dmg ? ` <span class="tag bad">Trả tại Dock ${o.dmg}</span>` : ""}`);
      return `<tr data-poid="${o.id}"><td><b>${o.po_no}</b><small>ASN: ${esc(o.asn_no || "Thiếu")}</small>${prioTag(o)}</td>
        <td>${esc(o.sku)} ${esc(o.name)}<small>${esc(o.supplier)} · ${STORE[o.storage]}</small>${warnHtml}${o.status === "pending" ? stepPills(o.plan_status) : ""}</td>
        <td class="r">${num(o.qty)} ${esc(o.unit)}<small>ASN: ${esc(o.asn_uom || "-")}</small></td>
        <td>${dmy(o.eta)}<small>HSD: ${o.asn_exp ? dmy(o.asn_exp) : "Chưa có"}</small></td>
        <td>${stBadge}</td>
        <td class="r"><div class="tools" style="justify-content:flex-end">${acts}${nextBtn(o)}</div></td></tr>`;
    }).join("");
    content = `<div class="card"><h2>Danh sách PO/ASN & Kiểm tra toàn vẹn tự động</h2>
      ${table(["PO / Ưu tiên", "Sản phẩm & Cảnh báo", "SL / UOM*", "ETA / HSD", "Trạng thái", ""], body)}</div>`;
  } else if (tab === "cv2") {
    const body = pend.map((o) => {
      const opt = o.dock_opts[0];
      const rec = opt ? `Gợi ý: <b>${opt.dock}</b> · ${opt.slot} (${opt.workers} người, ~${opt.est_min}p)` : "Hết slot trống";
      return `<tr data-poid="${o.id}"><td><b>${o.po_no}</b> ${prioTag(o)}<small>${esc(o.sku)} · ${num(o.qty)} thùng (${STORE[o.storage]})</small></td>
        <td>${dmy(o.eta)}</td>
        <td>${o.dock ? `<span class="loc">${esc(o.dock)}</span> <b>${esc(o.slot_time)}</b><small>${o.workers} người · ${esc(o.forklift || "")}</small>` : `<span class="tag warn">Chưa xếp lịch</span><small>${rec}</small>`}</td>
        <td class="r">${can("po.receive") ? `<button class="btn sm" onclick="poScheduleModal(${o.id})">${o.dock ? "Đổi lịch / Xử lý trễ" : "Xếp Time-slot"}</button>` : ""}${o.dock ? nextBtn(o) : ""}</td></tr>`;
    }).join("");
    content = `<div class="card"><h2>Biểu đồ công suất cửa nhập (Dock Capacity N1–N4 · 07:30–16:30)</h2>${dockGantt(pend)}</div>
      <div class="card"><h2>Điều phối lịch xe & Phân bổ nguồn lực</h2>${table(["Đơn PO / Ưu tiên", "Ngày đến", "Lịch cửa & Nguồn lực", ""], body)}</div>`;
  } else if (tab === "cv3") {
    const body = pend.map((o) => {
      const ac = o.area_check;
      const warns = ac.warnings.length
        ? ac.warnings.map((w) => `<div class="callout warn" style="margin:4px 0;padding:6px 10px;font-size:.8rem">${esc(w)}</div>`).join("")
        : `<span class="tag ok">Đủ sức chứa & đạt điều kiện bảo quản</span>`;
      return `<tr data-poid="${o.id}"><td><b>${o.po_no}</b><small>${esc(o.sku)} · ${num(o.qty)} thùng</small></td>
        <td><b>${esc(ac.zone_name)}</b> (${ac.zone_code})
          ${hbar("Sau khi nhập", ac.zone_after_pct, `${ac.zone_pct}% → ${ac.zone_after_pct}%`, capCls(ac.zone_after_pct))}
          <small>Còn trống ${ac.free_bins}/${ac.total_bins} ô kệ · Khu QC: ${ac.qc_reserved ? "Đã giữ chỗ Khu 8" : "Không yêu cầu"}</small></td>
        <td>${warns}</td>
        <td class="r">${o.area_ready ? `<span class="tag ok">✓ Đã sẵn sàng</span>${nextBtn(o)}` : (can("po.receive") ? `<button class="btn sm" onclick="run(() => api('/pos/${o.id}/area-ready', 'POST'), 'Đã xác nhận sẵn sàng mặt bằng')">Xác nhận mặt bằng</button>` : "")}</td></tr>`;
    }).join("");
    content = `<div class="card"><h2>Kiểm tra quỹ mặt bằng (Staging · Khu QC · Storage Zone)</h2>
      ${table(["PO / Hàng", "Sức chứa vùng lưu trữ đích", "Cảnh báo điểm nghẽn", ""], body)}</div>`;
  } else {
    const body = pend.map((o) => {
      const pl = o.pre_label;
      return `<tr data-poid="${o.id}"><td><b>${o.po_no}</b><small>Dock ${esc(o.dock || "-")} · ${esc(o.slot_time || "-")}</small>
          ${o.gate_pass ? `<span class="tag ok">Thẻ ${esc(o.gate_pass)} · ${esc(o.plate || "")}</span>` : `<span class="tag warn">Chưa cập bến</span>`}</td>
        <td><span class="loc">${esc(pl.batch_id)}</span><div class="tools" style="margin-top:4px">${pl.badges.map((b) => `<span class="tag info">${esc(b)}</span>`).join("")}</div></td>
        <td><ul class="list" style="font-size:.8rem">${pl.checklist.map((c) => `<li style="padding:3px 0">• ${esc(c)}</li>`).join("")}</ul></td>
        <td class="r"><div class="tools" style="justify-content:flex-end">
          <button class="btn sm ghost" onclick="poPrint(${o.id})">In phiếu & Tem</button>
          ${can("po.receive") && o.plan_status !== "arrived" ? `<button class="btn sm" onclick="poArrive(${o.id})">Cấp thẻ cổng</button>` : ""}
          ${can("po.receive") && o.plan_status === "arrived" ? `<button class="btn sm ok" onclick="poRecv(${o.id})">Nhận vào kho</button>
            <button class="btn sm red" onclick="poRejectModal(${o.id})">Từ chối tại Dock</button>` : ""}
        </div></td></tr>`;
    }).join("");
    const rejRows = rejs.map((r) => `<tr><td><b>${esc(r.rej_no)}</b><small>${dmyt(r.created_at)}</small></td>
      <td><b>${esc(r.po_no)}</b> · ${esc(r.sku)}<small>${esc(r.supplier || "-")}</small></td>
      <td><span class="tag ${r.kind === "full" ? "bad" : "warn"}">${r.kind === "full" ? "Từ chối toàn bộ" : "Trả 1 phần hỏng"}</span>
        <small>Trả NCC: <b>${num(r.qty_rejected)}</b> · Nhập kho: ${num(r.qty_accepted)}</small></td>
      <td>${r.measured_temp != null ? `<b>${r.measured_temp}°C</b><br>` : ""}${esc(r.reason)}<small>Xe ${esc(r.plate || "-")} · ${esc(r.driver || "-")}</small></td>
      <td class="r"><button class="btn sm ghost" onclick="poPrintReject(${r.id})">In biên bản ký</button></td></tr>`).join("");
    content = `<div class="card"><h2>Pre-labeling FEFO, Checklist an toàn cổng, Tiếp nhận & Từ chối ngay tại Dock</h2>
        ${table(["PO / Thẻ cổng", "Mã lô & Tem tạm", "Checklist kiểm tra tại Dock", ""], body)}</div>
      <div class="card"><h2>Biên bản Từ chối & Hoàn trả NCC ngay tại Dock (RTV)</h2>
        ${table(["Số biên bản", "PO / NCC", "Loại & Số lượng", "Nhiệt độ đo & Lý do hiện trường", ""], rejRows)}</div>`;
  }

  const kvis = analysis ? `<div class="card"><div class="head"><div><h2>Kvis · Phân tích Inbound</h2>
      <p class="sub">${analysis.stats.total} PO · ${analysis.findings.length} phát hiện · ${esc(analysis.generated_at)}</p></div>
      <button id="inbRefreshKvisBtn" class="btn ghost" onclick="inbRefreshKvis()">Analyze Again</button></div>
      ${analysis.findings.length ? table(["PO", "Ưu tiên", "Vấn đề", "Bằng chứng", "Đi tới"], analysis.findings.map((f) => {
        const po = pos.find((x) => x.po_no === f.entity_id);
        const priority = f.severity === "critical" || f.severity === "high" ? "Cao" : f.severity === "medium" ? "Trung bình" : "Thấp";
        return `<tr data-poid="${po?.id || ""}"><td><b>${esc(f.entity_id)}</b></td><td>${priority}</td>
          <td>${esc(f.message)}</td><td>${esc(f.field)}: ${esc(JSON.stringify(f.actual))}<small>${esc(f.condition)}</small></td>
          <td>${po ? `<button class="btn sm" onclick="inbGoNext(${po.id},'${po.plan_status === "draft" ? "cv1" : po.plan_status === "validated" ? "cv2" : po.plan_status === "scheduled" ? "cv3" : "cv4"}')">Mở PO</button>` : "—"}</td></tr>`;
      }).join("")) : `<p class="sub">Không phát hiện vấn đề theo các quy tắc hiện có.</p>`}
      <small>Chính sách cần cấu hình: ${analysis.policy_unknown.map(esc).join(", ") || "không có"}.</small></div>`
    : `<div class="card"><h2>Kvis · Phân tích Inbound</h2><p class="sub">Phân tích hiện không khả dụng: ${esc(aiRes.reason?.message || "lỗi API")}</p></div>`;
  const recHtml = recommendations.length ? `<div class="card"><h3>Đề xuất đang theo dõi (${recommendations.length})</h3>${table(
    ["Mã", "PO", "Ưu tiên", "Đề xuất", "Lý do", "Đi tới / xử lý"], recommendations.map((r) => {
      const po = pos.find((x) => x.id === r.po_id);
      return `<tr><td>${esc(r.recommendation_id)}</td><td>${esc(r.po_no)}</td><td>${esc(r.priority)}</td>
        <td>${esc(r.title)}</td><td>${esc(r.reason)}<small>${esc(r.evidence.field)} = ${esc(String(r.evidence.actual ?? "Missing"))}</small></td>
        <td>${po ? `<button class="btn sm" onclick="inbGoNext(${po.id},'${r.target_step}')">Mở PO</button>` : "—"}
          ${can("ai.recommend.manage") ? `<button class="btn sm ok" onclick="inbRecDecision(${r.id},'accepted')">Nhận</button><button class="btn sm ghost" onclick="inbRecDecision(${r.id},'dismissed')">Bỏ qua</button>${r.status === "accepted" ? `<button class="btn sm" onclick="inbRecDecision(${r.id},'completed')">Xác minh xong</button>` : ""}` : ""}</td></tr>`;
    }))}</div>` : `<div class="card"><h3>Đề xuất Kvis</h3><p class="sub">${recommendationError ? `Không tải được đề xuất: ${esc(recommendationError)}` : "Hiện chưa có đề xuất cần xử lý. Chọn Analyze Again để chạy lại kiểm tra."}</p></div>`;

  return `<div class="head"><div><h1>Nhập hàng</h1>
    <p class="sub">Quy trình 4 bước: Rà soát PO/ASN → Điều phối Dock N1–N4 → Chuẩn bị mặt bằng/QC → Tem nhãn FEFO, Nhận kho & Từ chối tại Dock</p></div>
    <div class="tools">${can("vision.scan") && can("po.create") ? `<button class="btn ghost" onclick="poScan()">Nhập PO bằng camera</button>` : ""}${can("po.create") ? `<button class="btn" onclick="poAdd('manual')">+ Tạo PO</button>` : ""}</div></div>
    <div class="kpis">
      ${kpi("% PO có ASN", pctAsn + "%", `${hasAsn}/${pend.length} PO chờ đã có ASN`)}
      ${kpi("PO Cờ Đỏ (Lạnh/HSD ngắn)", urg, "Ưu tiên cửa N1–N2 & FEFO")}
      ${kpi("Đã xếp Time-slot", `${sched}/${pend.length}`, "Cửa nhập N1–N4 luồng chữ U")}
      ${kpi("Biên bản trả tại Dock", rejs.length, `${arrived} xe đang chờ dỡ hàng`)}
    </div>
    ${kvis}${recHtml}<section class="card inb-kvis-card" aria-labelledby="inbKvisTitle"><h3 id="inbKvisTitle">Trao đổi với Kvis</h3>
      <label for="inbKvisQuestion" class="inb-kvis-label">Câu hỏi của bạn</label>
      <div class="inb-kvis-composer"><textarea id="inbKvisQuestion" rows="3" maxlength="1000" placeholder="Hỏi về PO, ASN hoặc lịch Dock"></textarea>
        <button id="inbKvisSendBtn" class="btn" onclick="inbAskKvis()">Gửi câu hỏi</button></div>
      <div class="inb-kvis-thread" aria-live="polite"><div id="inbKvisAskedQuestion" class="inb-kvis-asked" hidden></div>
        <div class="inb-kvis-answer-label">Kvis trả lời</div><div id="inbKvisReply" class="inb-kvis-reply"></div></div></section>${tabs}${content}`;
}

const WS_TASKS = [
  ["cv1", "PO / ASN Validation", "Đối chiếu ASN, HSD và đơn vị tính trước khi khóa chứng từ."],
  ["cv2", "Dock & Time-slot Allocation", "Chốt cửa nhập, khung giờ và nguồn lực dỡ hàng."],
  ["cv3", "Receiving Preparation & QC", "Xác nhận staging, khu QC và vị trí lưu trữ đã sẵn sàng."],
  ["cv4", "Receiving & FEFO", "Cấp thẻ cổng, kiểm đếm, QC và nhập lô theo FEFO."],
];

function wsSelectedId() {
  const saved = Number(localStorage.getItem("stockops.inbound.selectedPo") || 0);
  return workstationQueue.some((o) => o.id === saved) ? saved : workstationQueue[0]?.id;
}

function wsProgress(o) {
  return o?.progress ?? { draft: 0, validated: 25, scheduled: 50, ready_area: 75, arrived: 90, received: 100, rejected: 100 }[o?.plan_status] ?? 0;
}

async function wsLoad(poId) {
  workstation = await api(`/inbound/workstation/orders/${poId}`);
}

async function wsSwitch(poId) {
  if (!poId || workstation?.order?.id === poId) return;
  workstationSaveState = "Saving…";
  try {
    const current = workstation;
    workstation = await api("/inbound/workstation/sessions/switch", "POST", {
      from_po_id: current?.order?.id,
      to_po_id: poId,
      current_task_id: current?.current_task_id,
      draft: current?.draft || {},
      expected_version: current?.version,
    });
    localStorage.setItem("stockops.inbound.selectedPo", String(poId));
    workstationSaveState = "Saved";
    window.route();
  } catch (e) {
    workstationSaveState = "Error";
    toast(`Không thể chuyển PO: ${e.message}`, false);
  }
}

function wsDraftInput(el) {
  if (!workstation) return;
  workstation.draft = { ...(workstation.draft || {}), notes: el.value };
  workstationSaveState = "Saving…";
  clearTimeout(workstationSaveTimer);
  workstationSaveTimer = setTimeout(() => {
    workstationDraftSave = (async () => {
      try {
      const out = await api(`/inbound/workstation/sessions/${workstation.id}/draft`, "POST", {
        draft: workstation.draft, current_task_id: workstation.current_task_id, expected_version: workstation.version,
      });
      workstation.version = out.version;
      workstationSaveState = "Saved";
      const state = document.getElementById("wsSaveState");
      if (state) state.textContent = workstationSaveState;
    } catch (e) {
      workstationSaveState = "Error";
      toast(`Không lưu được draft: ${e.message}`, false);
    }
    })();
  }, 600);
  const state = document.getElementById("wsSaveState");
  if (state) state.textContent = workstationSaveState;
}

function wsChoose(id) {
  localStorage.setItem("stockops.inbound.selectedPo", String(id));
  if (workstation?.order?.id) return wsSwitch(id);
  window.route();
}

function wsFilterQueue() {
  const q = (document.querySelector(".ws-search")?.value || "").toLowerCase();
  const f = document.getElementById("wsQueueFilter")?.value || "all";
  document.querySelectorAll(".ws-queue-item").forEach((item) => {
    const hay = item.textContent.toLowerCase();
    item.hidden = !hay.includes(q) || (f !== "all" && !hay.includes(f));
  });
}

function wsTaskAction(o, task) {
  if (!can("po.receive") || o.status !== "pending") return "";
  const back = (step, label) => `<button class="btn sm ghost" onclick="wsRewind(${o.id},'${step}','${label}')">← Quay lại ${label}</button>`;
  if (task === "cv1") return `<div class="ws-actions"><button class="btn sm ghost" onclick="poAsnEdit(${o.id})">Sửa ASN</button>${o.plan_status === "draft" ? `<button class="btn sm" onclick="run(() => api('/pos/${o.id}/validate','POST'), 'CV1 hoàn tất — chuyển sang CV2: Xếp lịch Dock & Time-slot')">Xác nhận PO/ASN</button>` : `<span class="tag ok">Đã xác nhận</span>`}</div>`;
  if (task === "cv2") return `<div class="ws-actions"><button class="btn sm" onclick="poScheduleModal(${o.id})">${o.dock ? "Đổi lịch Dock" : "Xếp Time-slot"}</button>${back("cv1", "CV1")}</div>`;
  if (task === "cv3") return o.area_ready ? `<div class="ws-actions"><span class="tag ok">Mặt bằng đã sẵn sàng</span>${back("cv2", "CV2")}</div>` : `<div class="ws-actions"><button class="btn sm" onclick="run(() => api('/pos/${o.id}/area-ready','POST'), 'Đã xác nhận mặt bằng')">Xác nhận mặt bằng</button>${back("cv2", "CV2")}</div>`;
  if (task === "cv4") return o.plan_status !== "arrived" ? `<div class="ws-actions"><button class="btn sm" onclick="poArrive(${o.id})">Cấp thẻ cổng</button>${back("cv3", "CV3")}</div>` : `<div class="ws-actions">${can("vision.scan") ? `<button class="btn sm ghost" onclick="poScan()">Quét nhãn / phiếu nhận</button>` : ""}<button class="btn sm ok" onclick="poRecv(${o.id})">Nhận vào kho</button><button class="btn sm red" onclick="poRejectModal(${o.id})">Từ chối tại Dock</button>${back("cv3", "CV3")}</div>`;
  return "";
}

function wsRewind(poId, targetStep, label) {
  clearTimeout(workstationSaveTimer);
  run(async () => {
    await workstationDraftSave;
    return api(`/pos/${poId}/rewind`, "POST", { target_step: targetStep });
  }, `Đã quay lại ${label}`);
}

async function wsAskKvis() {
  const input = document.getElementById("wsKvisQuestion"), messages = document.getElementById("wsKvisMessages");
  if (!input?.value.trim() || !messages || !workstation?.order?.id) return;
  const poId = workstation.order.id;
  const question = input.value.trim();
  const history = wsKvisHistory(poId);
  history.push({ role: "user", content: question, ts: Date.now() });
  history.push({ role: "assistant", content: "Kvis đang phân tích…", ts: Date.now(), pending: true });
  wsSaveKvisHistory(poId, history);
  input.value = "";
  messages.innerHTML = wsKvisMessagesHtml(history);
  messages.scrollTop = messages.scrollHeight;
  try {
    await ensureInboundMarkdownLibraries();
    const answer = await api("/ai/assistant", "POST", {
      text: question,
      po_id: poId,
      history: history.slice(0, -1).map((m) => ({ role: m.role, content: m.content })),
    });
    const markdown = answer.reply_markdown || answer.reply || "Không có kết quả.";
    history[history.length - 1] = { role: "assistant", content: markdown, ts: Date.now() };
    wsSaveKvisHistory(poId, history);
    messages.innerHTML = wsKvisMessagesHtml(history);
    await wsRenderKvisMessages();
    messages.scrollTop = messages.scrollHeight;
  } catch (e) {
    history[history.length - 1] = { role: "assistant", content: `Không thể xử lý: ${e.message}`, ts: Date.now(), error: true };
    wsSaveKvisHistory(poId, history);
    messages.innerHTML = wsKvisMessagesHtml(history);
  }
}

function wsKvisMessagesHtml(history) {
  if (!history.length) return `<div class="ws-kvis-empty">Đặt câu hỏi về PO hoặc Active Task này.</div>`;
  return history.map((m, i) => `<div class="ws-kvis-message ${m.role === "user" ? "user" : "assistant"}" data-kvis-message data-kvis-role="${m.role}" data-kvis-content="${esc(m.content)}"><div class="ws-kvis-message-label">${m.role === "user" ? "Bạn" : "Kvis"}</div>${m.role === "user" ? esc(m.content) : ""}</div>`).join("");
}

function wsAiPanel(analysis, recommendations, aiError, visiblePos) {
  if (!analysis) return `<section class="ws-ai-strip"><div class="ws-ai-head"><div><span class="eyebrow">KVIS INTELLIGENCE</span><h2>Cảnh báo & dự báo Inbound</h2><p>Không tải được dữ liệu AI: ${esc(aiError || "lỗi API")}</p></div><button class="btn sm ghost" onclick="inbRefreshKvis()">Analyze Again</button></div></section>`;
  const findings = analysis.findings || [];
  const findingRows = findings.slice(0, 6).map((f) => {
    const po = visiblePos.find((x) => x.po_no === f.entity_id);
    const tone = f.severity === "critical" || f.severity === "high" ? "bad" : "warn";
    return `<div class="ws-ai-item"><span class="tag ${tone}">${esc(f.severity)}</span><div><b>${esc(f.entity_id)}</b><p>${esc(f.message)}</p><small>${esc(f.condition)}</small></div>${po ? `<button class="btn sm ghost" onclick="wsChoose(${po.id})">Mở PO</button>` : ""}</div>`;
  }).join("");
  const recRows = recommendations.slice(0, 6).map((r) => {
    const po = visiblePos.find((x) => x.id === r.po_id);
    return `<div class="ws-ai-item"><span class="tag info">${esc(r.priority)}</span><div><b>${esc(r.po_no)}</b><p>${esc(r.title)}</p><small>${esc(r.reason)}</small></div>${po ? `<button class="btn sm ghost" onclick="wsChoose(${po.id})">Mở PO</button>` : ""}</div>`;
  }).join("");
  return `<section class="ws-ai-strip"><div class="ws-ai-head"><div><span class="eyebrow">KVIS INTELLIGENCE</span><h2>Cảnh báo & dự báo Inbound</h2><p>${analysis.stats.total} PO · ${findings.length} cảnh báo · cập nhật ${esc(analysis.generated_at)}</p></div><button class="btn sm ghost" onclick="inbRefreshKvis()">Analyze Again</button></div><div class="ws-ai-kpis"><span>Thiếu ASN <b>${analysis.stats.missing_asn}</b></span><span>Thiếu HSD <b>${analysis.stats.missing_expiry}</b></span><span>Chưa xếp Dock <b>${analysis.stats.unscheduled_dock}</b></span><span>Đề xuất đang theo dõi <b>${recommendations.length}</b></span></div><div class="ws-ai-grid"><div><h3>Cảnh báo cần xử lý</h3>${findingRows || `<p class="sub">Không có cảnh báo theo các luật hiện có.</p>`}</div><div><h3>Dự báo / đề xuất Kvis</h3>${recRows || `<p class="sub">Chưa có đề xuất cần xử lý.</p>`}</div></div></section>`;
}

async function render() {
  const [q, posResult, rejsResult, aiRes, recRes] = await Promise.allSettled([
    api("/inbound/workstation/queue"), api("/pos"), api("/pos/rejections"),
    api("/ai/inbound/analysis"), api("/ai/recommendations"),
  ]);
  if (q.status === "rejected") throw q.reason;
  workstationQueue = q.value.items || [];
  pos = posResult.status === "fulfilled" ? posResult.value : [];
  rejs = rejsResult.status === "fulfilled" ? rejsResult.value : [];
  const analysis = aiRes.status === "fulfilled" ? aiRes.value : null;
  const recommendations = recRes.status === "fulfilled" ? recRes.value.items || [] : [];
  const aiError = aiRes.status === "rejected" ? aiRes.reason?.message : recRes.status === "rejected" ? recRes.reason?.message : "";
  const selected = wsSelectedId();
  if (!selected) return `<div class="card empty">Chưa có PO Inbound.</div>`;
  // Reload the selected PO on each render so business actions (for example
  // validating CV1) immediately refresh the server-owned active task.
  await wsLoad(selected);
  const o = workstation.order;
  localStorage.setItem("stockops.inbound.selectedPo", String(selected));
  const active = WS_TASKS.find(([id]) => id === workstation.current_task_id) || WS_TASKS[0];
  const tasks = workstation.tasks || [];
  const transitionNotice = workstation.current_task_id === "cv2" && tasks.find((t) => t.task_id === "cv1")?.status === "COMPLETED"
    ? `<div class="callout info" role="status"><b>CV1 hoàn tất.</b> Quy trình đã chuyển sang CV2 — Dock & Time-slot Allocation. Tiếp tục xếp Dock và khung giờ.</div>` : "";
  const issues = o.status === "pending" && (!workstation.order.asn_no || !workstation.order.asn_exp || !workstation.order.dock)
    ? `<div class="callout warn">PO còn điều kiện cần xử lý trước khi hoàn tất bước hiện tại.</div>` : `<div class="callout ok">Không có cảnh báo blocking từ workflow hiện tại.</div>`;
  const queueHtml = workstationQueue.map((item) => `<button class="ws-queue-item ${item.id === o.id ? "selected" : ""}" onclick="wsChoose(${item.id})">
    <div class="ws-queue-top"><b>${esc(item.po_no)}</b><span class="tag ${item.priority === "urgent" ? "bad" : "info"}">${item.priority === "urgent" ? "Khẩn" : "Chuẩn"}</span></div>
    <div>${esc(item.supplier)} · ${esc(item.sku)}</div><div class="ws-muted">${num(item.qty)} ${esc(item.unit)} · ETA ${esc(item.eta || "-")}</div>
    <div class="ws-progress"><span style="width:${wsProgress(item)}%"></span></div><div class="ws-queue-bottom"><span>${wsProgress(item)}% · ${esc(item.plan_status || item.status)}</span><span>${item.work_session_status === "ACTIVE" ? "ACTIVE" : item.work_session_status === "PAUSED" ? "PAUSED" : "NEW"}</span></div>
    ${item.warning ? `<small class="ws-warning">⚠ ${esc(item.warning)}</small>` : ""}</button>`).join("");
  const taskHtml = WS_TASKS.map(([id, label]) => {
    const t = tasks.find((x) => x.task_id === id); const status = t?.status || "PENDING";
    return `<div class="ws-task ${id === active[0] ? "active" : ""}"><span class="ws-task-dot ${status.toLowerCase()}"></span><span>${label}</span><small>${status}</small></div>`;
  }).join("");
  const notes = esc(workstation.draft?.notes || "");
  const kvisHistory = wsKvisHistory(o.id);
  const kvisSeverity = o.status === "rejected" ? ["CRITICAL", "bad"]
    : o.status === "pending" && (!o.asn_no || !o.asn_exp || !o.dock) ? ["WARNING", "warn"] : ["INFO", "info"];
  const headerActions = `<div class="ws-toolbar">${can("vision.scan") && can("po.create") ? `<button class="btn ghost" onclick="poScan()">Nhập PO bằng camera</button>` : ""}${can("po.create") ? `<button class="btn" onclick="poAdd('manual')">+ Tạo PO</button>` : ""}</div>`;
  const poRejs = rejs.filter((r) => r.po_id === o.id);
  const endActions = `<div class="ws-end-actions"><button class="btn sm ghost" onclick="poPrint(${o.id})">In phiếu & Tem</button><button class="btn sm ghost" onclick="poExport(${o.id})">Xuất thông tin PO</button>${poRejs.length ? `<button class="btn sm ghost" onclick="poPrintReject(${poRejs[0].id})">In biên bản RTV</button>` : ""}</div>`;
  const kvisPanel = `<aside class="ws-kvis ${kvisMode === "expanded" ? "ws-kvis-expanded" : "ws-kvis-compact"}">
    <div class="ws-panel-title"><div><h2>Kvis Assistant</h2><p>PO context: ${esc(o.po_no)}</p></div><span class="kvis-mark">K</span></div>
    <div class="ws-kvis-context"><span>Active Task</span><b>${esc(active[1])}</b><span>PO status</span><b>${esc(o.status.toUpperCase())}</b><span>Severity</span><b class="tag ${kvisSeverity[1]}">${kvisSeverity[0]}</b></div>
    ${kvisMode === "compact" ? `<div class="ws-kvis-compact-summary"><h3>Conclusion</h3><p>${esc(wsKvisSummary(o.id))}</p><small>${kvisHistory.length ? `${Math.ceil(kvisHistory.length / 2)} lượt hội thoại riêng cho PO này` : "Chưa có hội thoại"}</small></div><button class="btn ws-kvis-expand" onclick="wsToggleKvis()">Expand Conversation</button>`
      : `<div id="wsKvisMessages" class="ws-kvis-messages" aria-live="polite">${wsKvisMessagesHtml(kvisHistory)}</div><div class="ws-kvis-composer"><textarea id="wsKvisQuestion" rows="3" maxlength="1000" placeholder="Hỏi về PO, ASN, Dock, QC hoặc Receiving…"></textarea><div class="ws-kvis-composer-actions"><small>Context: ${esc(o.po_no)}</small><button class="btn" onclick="wsAskKvis()">Gửi câu hỏi</button><button class="btn ghost" onclick="wsToggleKvis()">Thu gọn</button></div></div>`}
  </aside>`;
  return `${wsAiPanel(analysis, recommendations, aiError, pos)}<div class="inbound-workstation ${kvisMode === "expanded" ? "ws-layout-kvis-expanded" : "ws-layout-kvis-compact"}">
    <aside class="ws-queue"><div class="ws-panel-title"><div><h2>Order Queue</h2><p>${workstationQueue.length} PO · chuyển không reload trang</p></div><span class="ws-live-dot">LIVE</span></div>
      <input class="ws-search" placeholder="Tìm PO, NCC, SKU…" oninput="wsFilterQueue()"><select id="wsQueueFilter" class="ws-search" onchange="wsFilterQueue()"><option value="all">Tất cả trạng thái</option><option value="khẩn">Ưu tiên khẩn</option><option value="active">Session ACTIVE</option><option value="paused">Session PAUSED</option><option value="new">Chưa mở session</option></select>
      <div class="ws-queue-list">${queueHtml}</div></aside>
    <main class="ws-main"><div class="ws-order-head"><div><div class="eyebrow">INBOUND WORKSTATION · ${esc(active[1])}</div><h1>${esc(o.po_no)}</h1><p>${esc(o.name)} · ${esc(o.supplier)} · ${esc(o.sku)}</p></div><div><div class="ws-save"><span id="wsSaveState">${workstationSaveState}</span><span class="tag ${o.status === "received" ? "ok" : "info"}">${esc(o.status === "received" ? "COMPLETED" : o.status.toUpperCase())}</span></div>${headerActions}</div></div>
      <div class="ws-summary"><div><span>Quantity</span><b>${num(o.qty)} ${esc(o.unit)}</b></div><div><span>Expected arrival</span><b>${esc(o.eta || "-")}</b></div><div><span>ASN</span><b>${esc(o.asn_no || "Chưa có")}</b></div><div><span>Dock</span><b>${esc(o.dock || "Chưa xếp")}</b></div></div>
      <section class="ws-card"><div class="ws-section-head"><div><h2>Workflow progress</h2><p>Active task: <b>${active[1]}</b></p></div><strong>${wsProgress(o)}%</strong></div><div class="ws-task-list">${taskHtml}</div></section>
      <section class="ws-card ws-active-task"><div class="ws-section-head"><div><span class="tag info">ACTIVE TASK</span><h2>${active[1]}</h2><p>${active[2]}</p></div>${wsTaskAction(o, active[0])}</div>${transitionNotice}${issues}<label class="ws-label">Operator notes / draft state <span id="wsSaveStateInline">${workstationSaveState}</span></label><textarea class="ws-draft" oninput="wsDraftInput(this)" placeholder="Ghi chú xử lý sẽ tự động lưu…">${notes}</textarea></section>
      <section class="ws-card"><div class="ws-section-head"><div><h2>Validation & evidence</h2><p>Business validation vẫn chạy ở backend trước khi hoàn tất task.</p></div><button class="btn sm ghost" onclick="run(async()=>{const r=await api('/inbound/workstation/sessions/${workstation.id}/tasks/${active[0]}/validate','POST'); if(!r.valid) throw new Error(r.message)}, 'Validation đạt')">Validate task</button></div><div class="ws-evidence"><span>ASN readiness <b>${o.asn_no && o.asn_exp ? "Ready" : "Missing"}</b></span><span>Dock readiness <b>${o.dock && o.slot_time ? "Ready" : "Missing"}</b></span><span>Area/QC <b>${o.area_ready ? "Ready" : "Pending"}</b></span></div>${endActions}</section>
    </main>
    ${kvisPanel}
  </div>`;
}

Object.assign(window, { inbTab, inbGoNext, inbRefreshKvis, inbAskKvis, wsChoose, wsDraftInput, wsFilterQueue, wsAskKvis, wsToggleKvis, wsRewind, poScan, poAdd, poFillSample, poDownloadTemplate, poRunParse, poSaveParsed, poAsnEdit, poPickOpt, poScheduleModal, poArrive, poRecv, poRejectModal, poPrint, poPrintReject, poExport });

export const page = { perm: ["po.view"], id: "inb", name: "Nhập hàng", desc: "Chứng từ, lịch xe, nhận lô", icon: "inb", render, wide: true, after: () => { wsRenderKvisMessages(); } };
