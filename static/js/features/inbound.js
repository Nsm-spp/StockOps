// Feature: Nhập hàng (Nhóm 1 Inbound: CV1–CV4) — PO/ASN, Time-slot & Dock N1–N4, Mặt bằng/QC, Tem nhãn FEFO & Nhận kho.
import { api, can, me, table, form, kpi, hbar, capCls, openModal, closeModal, dmy, dmyt, num, esc, STORE, toast, today, tienBangChu, ngayThangNam, openPthModal, printPthSlip } from "../core.js";
import { openScanModal } from "./vision.js";

let pos = [];
let rejs = [];
let supRets = [];
let prods = [];

// Tìm thông tin đầy đủ PO từ danh sách /pos hoặc phiên Workstation hiện tại (kể cả PO đã nhận/từ chối)
function findPo(id) {
  const fromList = pos.find((x) => x.id === id);
  if (fromList) return fromList;
  if (workstation?.order?.id === id) return workstation.order;
  return workstationQueue.find((x) => x.id === id) || null;
}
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
  const o = findPo(id);
  if (!o) return;
  const pl = o.pre_label || { batch_id: o.pre_batch || o.asn_batch || o.po_no, badges: [], checklist: [] };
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
  const o = findPo(id);
  if (!o) return;
  form("Bổ sung / Chuẩn hóa chứng từ ASN — " + o.po_no, [
    { k: "asn_no", label: "Mã ASN từ nhà cung cấp", val: o.asn_no || ("ASN-" + Date.now().toString().slice(-4)) },
    { k: "asn_uom", label: "Đơn vị tính chuẩn hóa (PO yêu cầu: " + o.unit + ")", val: o.unit },
    { k: "asn_batch", label: "Mã lô sản xuất (NCC)", val: o.asn_batch || (o.pre_label?.batch_id || o.pre_batch || o.asn_batch || o.po_no), opt: 1 },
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
  const o = findPo(id);
  if (!o) return;
  const opt0 = (o.dock_opts?.[0]) || { dock: "N1", slot: INB_SLOTS[0], est_min: 45, workers: 2, forklift: "Xe nâng tiêu chuẩn" };
  const optsHtml = (o.dock_opts || []).map((p, i) => `<li><b>Phương án ${i + 1}:</b> Cửa <span class="loc">${p.dock}</span> · Khung <b>${p.slot}</b> · ~${p.est_min} phút · ${p.workers} người · ${esc(p.forklift)}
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
  const o = findPo(id);
  if (!o) return;
  form("Cấp thẻ an toàn cổng & Xe cập bến (" + o.po_no + ")", [
    { k: "plate", label: "Biển số xe giao hàng", val: o.plate || "51D-778.90" },
    { k: "driver", label: "Tên tài xế", val: o.driver || "Nguyễn Văn Minh" },
    { k: "pre_batch", label: "Mã lô chuẩn FEFO (dán tem tạm)", val: (o.pre_label?.batch_id || o.pre_batch || o.asn_batch || o.po_no) },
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
  const o = findPo(id);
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

const REJ_REASONS = [
  "Nhiệt độ thùng xe vượt ngưỡng bảo quản",
  "Hàng hết hạn hoặc dưới chuẩn % HSD nhập kho",
  "Bao bì móp méo, rách vỡ hoặc ẩm ướt diện rộng",
  "Sai mã SKU / sai quy cách so với PO",
  "Không có chứng từ an toàn / nhiễm mùi lạ",
];

// Cộng thêm n ngày vào chuỗi YYYY-MM-DD (dùng làm HSD mặc định hợp lệ sau hôm nay khi ASN chưa ghi HSD)
function addDaysIso(iso, n) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Mã số Phiếu nhập kho theo chuẩn Mẫu 01-VT: PNK-YYYYMMDD-<số PO>
function pnkNo(o) {
  const ymd = (o.eta && o.status === "received" ? o.eta : today()).replace(/-/g, "");
  return `PNK-${ymd}-${String(o.po_no || "").replace(/^PO-?/i, "")}`;
}

// In Phiếu nhập kho chính thức theo Mẫu số 01 - VT (Thông tư 200/2014/TT-BTC)
function poPrintSlip(id, overrideQty = null) {
  const o = findPo(id);
  if (!o) return;
  const actQty = overrideQty != null ? Math.max(0, Number(overrideQty) || 0) : (o.status === "received" ? o.recv : (o.status === "rejected" ? 0 : o.qty));
  const price = Number(o.price) || 0;
  const total = actQty * price;
  const dateIso = today();
  const slipNo = pnkNo(o);
  const deliverer = o.driver ? `${o.driver} (${o.supplier || "Nhà cung cấp"})` : `Đại diện giao hàng (${o.supplier || "Nhà cung cấp"})`;
  const keeper = me?.name || "Thủ kho tiếp nhận";
  const zName = o.area_check?.zone_name || STORE[o.storage] || "Kho tiếp nhận";
  const unitCap = (o.unit || "Thùng").charAt(0).toUpperCase() + (o.unit || "thùng").slice(1);
  const docsTxt = [
    `01 Đơn mua hàng số ${o.po_no}`,
    o.asn_no ? `01 Thông báo giao hàng (ASN) số ${o.asn_no}` : "",
    o.need_qc ? "01 Biên bản kiểm tra chất lượng (QC) nhập kho" : "",
  ].filter(Boolean).join(", ");

  const w = window.open("", "_blank", "width=900,height=780");
  if (!w) return toast("Trình duyệt đang chặn cửa sổ in — hãy cho phép popup", false);
  w.document.write(`<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><title>Phiếu nhập kho ${esc(slipNo)}</title>
    <style>body{font-family:"Times New Roman",Times,serif;padding:28px 36px;color:#111;line-height:1.5;font-size:14px}
    .hdr{display:flex;justify-content:space-between;align-items:flex-start}
    .hdr-r{text-align:center}
    .ttl{text-align:center;margin:14px 0 12px;position:relative}
    .ttl h1{margin:0;font-size:21px;letter-spacing:.5px}
    .acct{position:absolute;right:24px;top:4px;text-align:left;font-size:13.5px}
    .meta p{margin:4px 0}
    table{width:100%;border-collapse:collapse;margin:12px 0;font-size:13.5px}
    th,td{border:1px solid #222;padding:6px 8px;vertical-align:middle}
    th{text-align:center;font-weight:700}
    .c{text-align:center}.r{text-align:right}
    .sigs{display:grid;grid-template-columns:repeat(4,1fr);gap:16px;margin-top:24px;text-align:center}
    .sig-space{height:72px}
    @media print{.noprint{display:none}}</style></head><body>
    <div style="text-align:right;margin-bottom:8px" class="noprint">
      <button onclick="window.print()" style="padding:6px 14px;cursor:pointer;font-family:sans-serif">In / Lưu PDF Phiếu nhập kho</button>
    </div>
    <div class="hdr">
      <div><b>Đơn vị:</b> Hệ thống Kho Thông Minh StockOps<br><b>Bộ phận:</b> Kho vận &amp; Tiếp nhận</div>
      <div class="hdr-r"><b>Mẫu số 01 - VT</b><br><i>(Ban hành theo Thông tư số 200/2014/TT-BTC<br>ngày 22/12/2014 của Bộ Tài chính)</i></div>
    </div>
    <div class="ttl">
      <h1>PHIẾU NHẬP KHO</h1>
      <div><i>${esc(ngayThangNam(dateIso))}</i></div>
      <div>Số: <b>${esc(slipNo)}</b></div>
      <div class="acct">Nợ: 1561<br>Có: 331</div>
    </div>
    <div class="meta">
      <p>- Họ và tên người giao hàng: ${esc(deliverer)}${o.plate ? ` — Biển số xe: ${esc(o.plate)}` : ""}</p>
      <p>- Theo chứng từ đơn mua số ${esc(o.po_no)}${o.asn_no ? `, ASN số ${esc(o.asn_no)}` : ""} ngày ${esc(dmy(o.eta))} của ${esc(o.supplier || "Nhà cung cấp")}</p>
      <p>- Nhập tại kho: Kho Tổng StockOps (Khu vực ${esc(zName)}${o.dock ? ` · Cửa ${esc(o.dock)}` : ""}) - Địa điểm: KCN Sóng Thần 1, Bình Dương</p>
    </div>
    <table>
      <thead>
        <tr>
          <th rowspan="2" style="width:40px">STT</th>
          <th rowspan="2">Tên, nhãn hiệu, quy cách, phẩm chất<br>vật tư, dụng cụ, sản phẩm, hàng hóa</th>
          <th rowspan="2" style="width:82px">Mã số</th>
          <th rowspan="2" style="width:64px">Đơn vị<br>tính</th>
          <th colspan="2">Số lượng</th>
          <th rowspan="2" style="width:95px">Đơn giá<br>(VNĐ)</th>
          <th rowspan="2" style="width:110px">Thành tiền<br>(VNĐ)</th>
        </tr>
        <tr><th style="width:78px">Theo<br>chứng từ</th><th style="width:72px">Thực<br>nhập</th></tr>
        <tr><th>A</th><th>B</th><th>C</th><th>D</th><th>1</th><th>2</th><th>3</th><th>4</th></tr>
      </thead>
      <tbody>
        <tr>
          <td class="c">1</td>
          <td>${esc(o.name)}${o.pack ? ` (Quy cách: ${o.pack} đv/${esc(o.unit)})` : ""}</td>
          <td class="c">${esc(o.sku)}</td>
          <td class="c">${esc(unitCap)}</td>
          <td class="c">${num(o.qty)}</td>
          <td class="c"><b>${num(actQty)}</b></td>
          <td class="r">${num(price)}</td>
          <td class="r"><b>${num(total)}</b></td>
        </tr>
        <tr>
          <td></td><td class="c"><b>Cộng</b></td><td class="c"><b>x</b></td><td class="c"><b>x</b></td>
          <td class="c"><b>${num(o.qty)}</b></td><td class="c"><b>${num(actQty)}</b></td>
          <td class="c"><b>x</b></td><td class="r"><b>${num(total)}</b></td>
        </tr>
      </tbody>
    </table>
    <div class="meta">
      <p>- Tổng số tiền (viết bằng chữ): <b><i>${esc(tienBangChu(total))}</i></b></p>
      <p>- Số chứng từ gốc kèm theo: ${esc(docsTxt)}</p>
    </div>
    <div style="text-align:right;margin-top:8px"><i>${esc(ngayThangNam(dateIso))}</i></div>
    <div class="sigs">
      <div><b>Người lập phiếu</b><br><i>(Ký, họ tên)</i><div class="sig-space"></div><b>${esc(keeper)}</b></div>
      <div><b>Người giao hàng</b><br><i>(Ký, họ tên)</i><div class="sig-space"></div><b>${esc(o.driver || "")}</b></div>
      <div><b>Thủ kho</b><br><i>(Ký, họ tên)</i><div class="sig-space"></div><b>${esc(keeper)}</b></div>
      <div><b>Kế toán trưởng</b><br><i>(Hoặc bộ phận có nhu cầu nhập)</i><br><i>(Ký, họ tên)</i><div class="sig-space"></div></div>
    </div></body></html>`);
  w.document.close();
}

// Hộp thoại Kiểm hàng & Đối chiếu 2 bên kiểu Excel (Chuẩn Phiếu Mua Hàng PO ↔ Thực tế NCC giao tại Dock):
// - Khớp 100%: báo Hợp lệ xanh, cho Nhóm 1 tiếp nhận ngay.
// - Có bất kỳ ô nào không khớp: tự động tô ĐỎ dòng/ô lệch, hiện cảnh báo và chuyển sang Nhóm 2 (Lưu kho) ra quyết định.
export function openRecvModal(o, pre = {}, initMode = "accept") {
  if (!o) return;
  let curMode = initMode === "reject" ? "reject" : "accept";
  const cold = o.storage === "chilled" || o.storage === "frozen";
  const tempStd = o.tmin != null && o.tmax != null ? `${o.tmin}..${o.tmax}°C` : (o.storage === "frozen" ? "≤ -18°C" : (o.storage === "chilled" ? "2–8°C" : "15–35°C"));
  const defExp = pre.exp || (o.asn_exp && o.asn_exp > today() ? o.asn_exp : addDaysIso(today(), o.shelf || 180));
  const defBatch = pre.batch_no || o.pre_batch || o.pre_label?.batch_id || ("L-" + o.sku.replace("SKU-", ""));
  const defQty = Number(pre.qty) > 0 ? Number(pre.qty) : o.qty;
  const price = Number(o.price) || 0;
  const zName = o.area_check?.zone_name || STORE[o.storage] || "Kho tiếp nhận";
  const slipNo = pnkNo(o);
  const poUom = (o.unit || "thùng").trim();
  const unitCap = poUom.charAt(0).toUpperCase() + poUom.slice(1);
  const docsTxt = [
    `01 Đơn mua ${o.po_no}`,
    o.asn_no ? `01 ASN số ${o.asn_no}` : "Chưa đính kèm ASN",
    o.need_qc ? "01 Biên bản kiểm tra chất lượng (QC) nhập kho" : "",
  ].filter(Boolean).join(", ");

  const state = {
    sku_ok: "1",
    actual_uom: (o.asn_uom || poUom).trim(),
    batch_no: defBatch,
    exp: defExp,
    measured_temp: cold ? (o.storage === "frozen" ? "-19" : "5") : "",
    qty: defQty,
    dmg: 0,
    rej_reason: REJ_REASONS[0],
    rej_temp: cold ? (o.storage === "frozen" ? "-5" : "12") : "",
    plate: o.plate || "51D-778.90",
    driver: o.driver || "Nguyễn Văn Minh",
    note: "",
  };

  const checkRowStates = () => {
    const skuOk = (document.getElementById("rvSkuOk")?.value ?? state.sku_ok) === "1";
    const actUom = (document.getElementById("rvUom")?.value ?? state.actual_uom).trim() || poUom;
    const actQty = Math.max(0, parseInt(document.getElementById("rvQty")?.value ?? state.qty, 10) || 0);
    const dmgQty = Math.max(0, parseInt(document.getElementById("rvDmg")?.value ?? state.dmg, 10) || 0);
    const expVal = document.getElementById("rvExp")?.value ?? state.exp;
    const rawTemp = document.getElementById("rvTemp")?.value ?? state.measured_temp;
    const hasTemp = String(rawTemp).trim() !== "";
    const tVal = hasTemp ? parseFloat(rawTemp) : null;

    const uomOk = actUom.toLowerCase() === poUom.toLowerCase();
    const diffQty = actQty - o.qty;
    const qtyOk = diffQty === 0;
    const dmgOk = dmgQty === 0;
    const expExpired = !expVal || expVal <= today();
    const expShort = !expExpired && !!o.asn_exp && expVal < o.asn_exp;
    const expOk = !expExpired && !expShort;
    let tempOk = true;
    if (tVal !== null && !Number.isNaN(tVal)) {
      if (o.storage === "frozen" && tVal > -15) tempOk = false;
      if (o.storage === "chilled" && (tVal < 0 || tVal > 10)) tempOk = false;
    }
    const amtDiff = (actQty - o.qty) * price;
    const amtOk = amtDiff === 0;

    const errs = [];
    if (!skuOk) errs.push("Sai mã SKU hoặc quy cách bao bì so với PO");
    if (!uomOk) errs.push(`Sai đơn vị tính (giao '${actUom}' ≠ PO '${poUom}')`);
    if (!qtyOk) errs.push(diffQty < 0 ? `Giao thiếu ${num(-diffQty)} ${poUom} so với PO` : `Giao dư +${num(diffQty)} ${poUom} vượt PO`);
    if (!dmgOk) errs.push(`Phát hiện ${num(dmgQty)} ${poUom} móp vỡ / hư hỏng`);
    if (!expOk) errs.push(expExpired ? `Hàng hết hạn sử dụng (${expVal || "-"})` : `HSD thực tế (${dmy(expVal)}) ngắn hơn cam kết PO/ASN (${dmy(o.asn_exp)})`);
    if (!tempOk) errs.push(`Nhiệt độ đo ${tVal}°C vượt ngưỡng bảo quản (${tempStd})`);

    return { skuOk, actUom, uomOk, actQty, diffQty, qtyOk, dmgQty, dmgOk, expVal, expExpired, expShort, expOk, tVal, tempOk, amtDiff, amtOk, errs };
  };

  const syncReconcileUi = () => {
    const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    const setHtml = (id, v) => { const el = document.getElementById(id); if (el) el.innerHTML = v; };
    const setRowCls = (id, ok) => {
      const tr = document.getElementById(id);
      if (tr) tr.className = `xl-row ${ok ? "ok" : "mismatch"}`;
    };

    if (curMode === "reject") {
      setTxt("pnkAct1", "0"); setTxt("pnkAct2", "0");
      setTxt("pnkTot1", "0"); setTxt("pnkTot2", "0");
      setTxt("pnkWords", tienBangChu(0));
      return;
    }

    const st = checkRowStates();
    const tot = st.actQty * price;
    setTxt("pnkAct1", num(st.actQty)); setTxt("pnkAct2", num(st.actQty));
    setTxt("pnkTot1", num(tot)); setTxt("pnkTot2", num(tot));
    setTxt("pnkWords", tienBangChu(tot));

    // Cập nhật từng dòng Excel 1..7 (tự động tô đỏ khi không khớp)
    setRowCls("xlR1", st.skuOk);
    setTxt("xlD1", st.skuOk ? "0 — Đúng mã & quy cách" : "Lệch mã / quy cách");
    setTxt("xlE1", st.skuOk ? "✓ Hợp lệ" : "✕ BÁO ĐỎ");

    setRowCls("xlR2", st.uomOk);
    setTxt("xlD2", st.uomOk ? "0 — Đồng nhất ĐVT" : `${st.actUom} ≠ ${poUom}`);
    setTxt("xlE2", st.uomOk ? "✓ Hợp lệ" : "✕ LỆCH ĐVT");

    setRowCls("xlR3", st.qtyOk);
    setTxt("xlD3", st.qtyOk ? `0 ${poUom} (Đủ 100%)` : `${st.diffQty > 0 ? "+" : ""}${num(st.diffQty)} ${poUom}`);
    setTxt("xlE3", st.qtyOk ? "✓ Giao đủ" : (st.diffQty < 0 ? "✕ THIẾU HÀNG" : "✕ GIAO DƯ"));

    setRowCls("xlR4", st.dmgOk);
    setTxt("xlD4", st.dmgOk ? "0 lỗi" : `+${num(st.dmgQty)} ${poUom} lỗi`);
    setTxt("xlE4", st.dmgOk ? "✓ Nguyên kiện" : "✕ CÓ HÀNG LỖI");

    setRowCls("xlR5", st.expOk);
    setTxt("xlD5", st.expOk ? "Đạt cam kết HSD" : (st.expExpired ? "Quá hạn!" : "Ngắn hơn PO/ASN"));
    setTxt("xlE5", st.expOk ? "✓ Hợp lệ" : "✕ LỆCH HSD");

    setRowCls("xlR6", st.tempOk);
    setTxt("xlD6", st.tVal === null || Number.isNaN(st.tVal) ? "Không đo / Đạt" : (st.tempOk ? `${st.tVal}°C (Trong ngưỡng)` : `${st.tVal}°C (Vượt ngưỡng)`));
    setTxt("xlE6", st.tempOk ? "✓ Hợp lệ" : "✕ VƯỢT NHIỆT");

    setRowCls("xlR7", st.amtOk);
    setTxt("xlActAmt", `${num(tot)} đ`);
    setTxt("xlD7", st.amtOk ? "0 đ" : `${st.amtDiff > 0 ? "+" : ""}${num(st.amtDiff)} đ`);
    setTxt("xlE7", st.amtOk ? "✓ Khớp giá trị" : "✕ LỆCH TIỀN");

    const vBox = document.getElementById("xlVerdict");
    const sBtn = document.getElementById("btnReconcileSubmit");
    if (vBox && sBtn) {
      if (st.errs.length === 0) {
        vBox.className = "xl-verdict ok";
        vBox.innerHTML = `<b>✓ ĐỐI CHIẾU HỢP LỆ 100% VỚI PHIẾU MUA HÀNG (${esc(o.po_no)}):</b> Tất cả 7 cột chỉ tiêu thực tế trùng khớp chuẩn PO của Bộ phận Mua hàng (${num(st.actQty)}/${num(o.qty)} ${esc(poUom)}). Nhóm 1 được phép xác nhận tiếp nhận ngay.`;
        sBtn.className = "btn ok";
        sBtn.textContent = "✓ Đối chiếu Hợp lệ — Tiếp nhận hàng (Chuyển Nhóm 2 xếp kệ)";
      } else {
        vBox.className = "xl-verdict bad";
        vBox.innerHTML = `<b>⚠ CẢNH BÁO KHÔNG TRÙNG KHỚP PHIẾU MUA HÀNG (${st.errs.length} chỉ tiêu báo đỏ):</b>
          <ul style="margin:6px 0 6px 18px;padding:0">${st.errs.map((e) => `<li><b>${esc(e)}</b></li>`).join("")}</ul>
          <div>Theo quy định phân quyền: Kho <b>tạm dừng tự nhập</b> khi lệch PO. Bấm nút bên dưới để lập <b>Hồ sơ Đối chiếu Lệch</b> chuyển sang <b>Nhóm 2 (Lưu kho &amp; Kiểm soát tồn kho)</b> thẩm định và ra quyết định cuối cùng!</div>`;
        sBtn.className = "btn red";
        sBtn.textContent = `⚠ Ghi nhận ${st.errs.length} điểm lệch PO & Chuyển Nhóm 2 ra quyết định`;
      }
    }
    setHtml("pnkMatchTag", st.errs.length === 0
      ? `<span class="tag ok">✓ Khớp 100% chuẩn Phiếu Mua Hàng (${num(st.actQty)}/${num(o.qty)} ${esc(poUom)})</span>`
      : `<span class="tag bad">⚠ Phát hiện ${st.errs.length} chỉ tiêu lệch PO — Yêu cầu chuyển Nhóm 2 quyết định</span>`);
  };

  const drawModal = () => {
    const deliverer = (state.driver || o.driver || "Đại diện NCC") + ` (${o.supplier || "Nhà cung cấp"})`;
    openModal(`<div class="head card-head" style="margin-bottom:8px">
        <h2>Đối chiếu Phiếu Mua Hàng (PO) &amp; Kiểm nhận tại Dock — ${esc(o.po_no)} ${prioTag(o)}</h2>
        <button type="button" class="btn sm ghost" id="btnPrintSlip">In Phiếu nhập 01-VT</button>
      </div>

      <div class="dec-switch" role="tablist" aria-label="Chế độ xử lý tại Dock" style="margin:6px 0 10px">
        <button type="button" class="dec-btn accept ${curMode === "accept" ? "on" : ""}" id="tabAccept">
          <b>📊 Đối chiếu 2 bên với Phiếu Mua Hàng (PO ↔ Thực giao)</b>
          <small>Khớp 100% → Tiếp nhận hợp lệ ngay · Có mục báo đỏ → Chuyển Nhóm 2 (Lưu kho) ra quyết định</small>
        </button>
        <button type="button" class="dec-btn reject ${curMode === "reject" ? "on" : ""}" id="tabReject">
          <b>✕ Từ chối khẩn cấp cả xe ngay tại cổng Dock</b>
          <small>Xe vi phạm nghiêm trọng an toàn cổng / niêm phong — lập biên bản RTV trả xe ngay</small>
        </button>
      </div>

      ${curMode === "accept" ? `<form id="poDecForm">
        <div class="xl-sheet">
          <div class="xl-bar">
            <div><b>BẢNG ĐỐI CHIẾU CHUẨN EXCEL:</b> Cột B (Phiếu Mua Hàng Bộ phận Mua hàng) ↔ Cột C (Kiểm đếm thực tế tại Dock)</div>
            <div class="tools">
              <button type="button" class="btn sm ghost" id="btnPresetMatch">Điền khớp đủ PO</button>
              <button type="button" class="btn sm ghost" id="btnPresetShort">Thử: NCC giao thiếu</button>
              <button type="button" class="btn sm ghost" id="btnPresetDmg">Thử: Hàng lỗi / lệch ĐVT</button>
            </div>
          </div>
          <div class="scroll">
            <table class="xl-tbl">
              <thead>
                <tr class="xl-cols">
                  <th style="width:34px">#</th>
                  <th style="width:19%">A — CHỈ TIÊU ĐỐI CHIẾU</th>
                  <th style="width:27%">B — CHUẨN PHIẾU MUA HÀNG (PO)</th>
                  <th style="width:28%">C — THỰC TẾ NCC GIAO TẠI DOCK</th>
                  <th style="width:14%">D — ĐỘ LỆCH (C − B)</th>
                  <th style="width:12%">E — KẾT QUẢ</th>
                </tr>
                <tr class="xl-heads">
                  <th></th>
                  <th>Hạng mục kiểm tra</th>
                  <th class="col-po">Theo đơn ${esc(o.po_no)} (${esc(o.supplier || "NCC")})</th>
                  <th class="col-act">Số liệu kiểm đếm thực tế (Nhập tại đây)</th>
                  <th>Chênh lệch</th>
                  <th style="text-align:center">Trạng thái</th>
                </tr>
              </thead>
              <tbody>
                <tr id="xlR1" class="xl-row ok">
                  <td class="xl-rn">1</td>
                  <td><b>Mã SKU &amp; Quy cách</b></td>
                  <td class="xl-po"><b>${esc(o.sku)}</b> — ${esc(o.name)}${o.pack ? `<small>Quy cách: ${o.pack} đv/${esc(poUom)}</small>` : ""}</td>
                  <td class="xl-act">
                    <select id="rvSkuOk" name="sku_ok">
                      <option value="1" ${state.sku_ok === "1" ? "selected" : ""}>✓ Đúng mã ${esc(o.sku)} &amp; đúng quy cách</option>
                      <option value="0" ${state.sku_ok === "0" ? "selected" : ""}>✕ Sai mã SKU / Sai quy cách đóng gói</option>
                    </select>
                  </td>
                  <td class="xl-diff" id="xlD1"></td>
                  <td class="xl-res" id="xlE1"></td>
                </tr>
                <tr id="xlR2" class="xl-row ok">
                  <td class="xl-rn">2</td>
                  <td><b>Đơn vị tính (ĐVT)</b></td>
                  <td class="xl-po"><b>${esc(poUom)}</b></td>
                  <td class="xl-act"><input id="rvUom" name="actual_uom" value="${esc(state.actual_uom)}" required></td>
                  <td class="xl-diff" id="xlD2"></td>
                  <td class="xl-res" id="xlE2"></td>
                </tr>
                <tr id="xlR3" class="xl-row ok">
                  <td class="xl-rn">3</td>
                  <td><b>Số lượng đạt chuẩn</b></td>
                  <td class="xl-po"><b>${num(o.qty)} ${esc(poUom)}</b></td>
                  <td class="xl-act"><input id="rvQty" name="qty" type="number" min="0" value="${esc(state.qty)}" required></td>
                  <td class="xl-diff" id="xlD3"></td>
                  <td class="xl-res" id="xlE3"></td>
                </tr>
                <tr id="xlR4" class="xl-row ok">
                  <td class="xl-rn">4</td>
                  <td><b>Hàng lỗi / móp vỡ</b></td>
                  <td class="xl-po"><b>0 ${esc(poUom)}</b> (Nguyên đai nguyên kiện)</td>
                  <td class="xl-act"><input id="rvDmg" name="dmg" type="number" min="0" value="${esc(state.dmg)}" required></td>
                  <td class="xl-diff" id="xlD4"></td>
                  <td class="xl-res" id="xlE4"></td>
                </tr>
                <tr id="xlR5" class="xl-row ok">
                  <td class="xl-rn">5</td>
                  <td><b>Số lô &amp; Hạn sử dụng</b></td>
                  <td class="xl-po">${o.asn_exp ? `Cam kết ≥ <b>${dmy(o.asn_exp)}</b>` : `Còn hạn (&gt; ${dmy(today())})`}<small>ASN lô: ${esc(o.asn_batch || defBatch)}</small></td>
                  <td class="xl-act">
                    <div style="display:grid;grid-template-columns:1fr 1.15fr;gap:6px">
                      <input id="rvBatch" name="batch_no" value="${esc(state.batch_no)}" required title="Số lô thực tế">
                      <input id="rvExp" name="exp" type="date" value="${esc(state.exp)}" required title="HSD trên bao bì">
                    </div>
                  </td>
                  <td class="xl-diff" id="xlD5"></td>
                  <td class="xl-res" id="xlE5"></td>
                </tr>
                <tr id="xlR6" class="xl-row ok">
                  <td class="xl-rn">6</td>
                  <td><b>Nhiệt độ bảo quản</b></td>
                  <td class="xl-po"><b>${esc(tempStd)}</b> (${esc(STORE[o.storage])})</td>
                  <td class="xl-act"><input id="rvTemp" name="measured_temp" type="number" step="0.1" value="${esc(state.measured_temp)}" placeholder="${cold ? "Nhập °C đo tại xe" : "Tùy chọn (°C)"}"></td>
                  <td class="xl-diff" id="xlD6"></td>
                  <td class="xl-res" id="xlE6"></td>
                </tr>
                <tr id="xlR7" class="xl-row ok">
                  <td class="xl-rn">7</td>
                  <td><b>Thành tiền đối chiếu</b></td>
                  <td class="xl-po"><b>${num(o.qty * price)} đ</b><small>Đơn giá PO: ${num(price)} đ/${esc(poUom)}</small></td>
                  <td class="xl-act"><b id="xlActAmt">${num(state.qty * price)} đ</b></td>
                  <td class="xl-diff" id="xlD7"></td>
                  <td class="xl-res" id="xlE7"></td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div id="xlVerdict" class="xl-verdict ok"></div>

        <div class="form-grid">
          <label class="full">Ghi chú hiện trường của người kiểm hàng (bắt buộc mô tả rõ nếu có dòng báo đỏ chuyển Nhóm 2)
            <input name="note" id="rvNote" value="${esc(state.note)}" placeholder="Vd: Đếm thực tế chỉ có 85 thùng trên pallet, thiếu 15 thùng so với PO...">
          </label>
        </div>

        <details style="margin:6px 0 10px">
          <summary style="cursor:pointer;font-weight:600;font-size:.85rem;color:var(--primary)">📄 Xem chi tiết Phiếu Nhập Kho (Mẫu số 01 - VT) đồng bộ theo số thực đếm</summary>
          <section class="pnk" aria-label="Chi tiết phiếu nhận hàng">
            <div class="pnk-top">
              <div><b>Đơn vị:</b> Hệ thống Kho Thông Minh StockOps<br><b>Bộ phận:</b> Kho vận &amp; Tiếp nhận</div>
              <div class="r"><b>Mẫu số 01 - VT</b><br><i>(Thông tư số 200/2014/TT-BTC của Bộ Tài chính)</i></div>
            </div>
            <div class="pnk-title">
              <h3>PHIẾU NHẬP KHO</h3>
              <small>${esc(ngayThangNam(today()))} · Số: <b>${esc(slipNo)}</b> · Người giao: ${esc(deliverer)} · Kho: ${esc(zName)}</small>
            </div>
            <div class="scroll">
              <table class="pnk-tbl">
                <thead>
                  <tr><th>STT</th><th>Tên, nhãn hiệu, quy cách hàng hóa</th><th>Mã số</th><th>ĐVT</th><th>Theo PO</th><th>Thực đếm</th><th>Đơn giá</th><th>Thành tiền</th></tr>
                </thead>
                <tbody>
                  <tr>
                    <td class="c">1</td><td><b>${esc(o.name)}</b></td><td class="c">${esc(o.sku)}</td><td class="c">${esc(unitCap)}</td>
                    <td class="c">${num(o.qty)}</td><td class="c"><b id="pnkAct1">${num(state.qty)}</b></td>
                    <td class="r">${num(price)}</td><td class="r"><b id="pnkTot1">${num(state.qty * price)}</b></td>
                  </tr>
                  <tr>
                    <td></td><td class="c"><b>Cộng</b></td><td class="c"><b>x</b></td><td class="c"><b>x</b></td>
                    <td class="c"><b>${num(o.qty)}</b></td><td class="c"><b id="pnkAct2">${num(state.qty)}</b></td>
                    <td class="c"><b>x</b></td><td class="r"><b id="pnkTot2">${num(state.qty * price)}</b></td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div class="pnk-foot">
              <div>- <b>Tổng số tiền (viết bằng chữ):</b> <i id="pnkWords">${esc(tienBangChu(state.qty * price))}</i> · <b>Chứng từ:</b> ${esc(docsTxt)}</div>
              <div id="pnkMatchTag" style="margin-top:4px"></div>
            </div>
          </section>
        </details>

        <div class="acts">
          <button type="button" class="btn ghost" onclick="closeModal()">Đóng</button>
          <button class="btn ok" id="btnReconcileSubmit">✓ Đối chiếu Hợp lệ — Tiếp nhận hàng</button>
        </div>
      </form>` : `<form id="poDecForm">
        <div class="form-grid">
          <label class="full">Lý do từ chối khẩn cấp cả chuyến ngay tại cửa nhập
            <select name="reason" id="rjReason">${REJ_REASONS.map((r) => `<option value="${esc(r)}" ${r === state.rej_reason ? "selected" : ""}>${esc(r)}</option>`).join("")}</select>
          </label>
          <label>Nhiệt độ đo thực tế tại thùng xe °C (${esc(tempStd)})<input name="measured_temp" id="rjTemp" type="number" step="0.1" value="${esc(state.rej_temp)}" placeholder="Không bắt buộc với hàng khô"></label>
          <label>Biển số xe giao hàng<input name="plate" id="rjPlate" value="${esc(state.plate)}"></label>
          <label>Họ tên tài xế / người giao ký nhận chở về<input name="driver" id="rjDriver" value="${esc(state.driver)}"></label>
          <label>Ghi chú chi tiết đối chiếu hiện trường<input name="note" id="rjNote" value="${esc(state.note)}" placeholder="Mô tả thêm tình trạng thực tế..."></label>
        </div>
        <div class="acts">
          <button type="button" class="btn ghost" onclick="closeModal()">Đóng</button>
          <button class="btn red">Xác nhận Từ chối &amp; Lập biên bản RTV</button>
        </div>
      </form>`}`);

    document.querySelector("#modal .box").classList.add("xwide");
    syncReconcileUi();

    const saveDraft = () => {
      if (curMode === "accept") {
        state.sku_ok = document.getElementById("rvSkuOk")?.value ?? state.sku_ok;
        state.actual_uom = document.getElementById("rvUom")?.value ?? state.actual_uom;
        state.batch_no = document.getElementById("rvBatch")?.value ?? state.batch_no;
        state.exp = document.getElementById("rvExp")?.value ?? state.exp;
        state.qty = parseInt(document.getElementById("rvQty")?.value ?? state.qty, 10) || 0;
        state.dmg = parseInt(document.getElementById("rvDmg")?.value ?? state.dmg, 10) || 0;
        state.measured_temp = document.getElementById("rvTemp")?.value ?? state.measured_temp;
        state.note = document.getElementById("rvNote")?.value ?? state.note;
      } else {
        state.rej_reason = document.getElementById("rjReason")?.value ?? state.rej_reason;
        state.rej_temp = document.getElementById("rjTemp")?.value ?? state.rej_temp;
        state.plate = document.getElementById("rjPlate")?.value ?? state.plate;
        state.driver = document.getElementById("rjDriver")?.value ?? state.driver;
        state.note = document.getElementById("rjNote")?.value ?? state.note;
      }
    };

    document.getElementById("btnPrintSlip").onclick = () => {
      const act = curMode === "reject" ? 0 : (parseInt(document.getElementById("rvQty")?.value ?? state.qty, 10) || 0);
      poPrintSlip(o.id, act);
    };
    document.getElementById("tabAccept").onclick = () => { if (curMode !== "accept") { saveDraft(); curMode = "accept"; drawModal(); } };
    document.getElementById("tabReject").onclick = () => { if (curMode !== "reject") { saveDraft(); curMode = "reject"; drawModal(); } };

    if (curMode === "accept") {
      ["rvSkuOk", "rvUom", "rvQty", "rvDmg", "rvBatch", "rvExp", "rvTemp"].forEach((id) => {
        const el = document.getElementById(id);
        if (el) { el.oninput = syncReconcileUi; el.onchange = syncReconcileUi; }
      });
      document.getElementById("btnPresetMatch").onclick = () => {
        document.getElementById("rvSkuOk").value = "1";
        document.getElementById("rvUom").value = poUom;
        document.getElementById("rvQty").value = o.qty;
        document.getElementById("rvDmg").value = 0;
        document.getElementById("rvExp").value = defExp;
        document.getElementById("rvTemp").value = cold ? (o.storage === "frozen" ? "-19" : "5") : "";
        syncReconcileUi();
      };
      document.getElementById("btnPresetShort").onclick = () => {
        const shortQ = Math.max(1, o.qty - Math.max(5, Math.round(o.qty * 0.2)));
        document.getElementById("rvQty").value = shortQ;
        document.getElementById("rvNote").value = `Kiểm đếm thực tế trên xe chỉ có ${shortQ}/${o.qty} ${poUom}, giao thiếu ${o.qty - shortQ} ${poUom} so với PO`;
        syncReconcileUi();
      };
      document.getElementById("btnPresetDmg").onclick = () => {
        const dmgQ = Math.min(o.qty, 6);
        document.getElementById("rvQty").value = Math.max(1, o.qty - dmgQ);
        document.getElementById("rvDmg").value = dmgQ;
        document.getElementById("rvUom").value = poUom === "thùng" ? "lốc" : "thùng";
        document.getElementById("rvNote").value = `Phát hiện ${dmgQ} kiện móp rách và lệch đơn vị đóng gói so với PO`;
        syncReconcileUi();
      };
    }

    document.getElementById("poDecForm").onsubmit = async (e) => {
      e.preventDefault();
      const v = Object.fromEntries(new FormData(e.target));
      try {
        if (curMode === "accept") {
          const res = await api(`/pos/${o.id}/reconcile`, "POST", { ...v, sku_ok: v.sku_ok === "1" });
          closeModal();
          toast(res.message, res.matched !== false);
        } else {
          const res = await api(`/pos/${o.id}/reject`, "POST", v);
          closeModal();
          toast(`Đã từ chối ${o.po_no} & lập biên bản ${res.rej_no || "RTV"}`);
        }
        window.route();
      } catch (x) { toast(x.message, false); }
    };
  };

  drawModal();
}

function poRejectModal(id) {
  poRecv(id, {}, "reject");
}

// pre: số lô, hạn dùng, số lượng đọc được từ ảnh nhãn (CV), nếu có
function poRecv(id, pre = {}, mode = "accept") {
  const o = findPo(id);
  openRecvModal(o, pre, mode);
}

// Chuyển đổi nhanh 1 Biên bản Từ chối tại Dock (RTV) sang định dạng chuẩn Mẫu số: 04 - TH (Xuất trả lại Nhà cung cấp)
function rejToPth(rejId) {
  const r = rejs.find((x) => x.id === rejId);
  if (!r) return null;
  const dateIso = String(r.created_at || today()).slice(0, 10);
  const price = Number(r.unit_price) || 0;
  return {
    pth_no: `PTH-${dateIso.replace(/-/g, "")}-${String(r.rej_no || r.id).replace(/^RTV-?/i, "").padStart(2, "0")}`,
    return_type: "supplier_out",
    partner_name: r.supplier || "Nhà cung cấp",
    contact_person: r.driver || "Tài xế giao nhận NCC",
    contact_phone: r.plate ? `Xe ${r.plate} · Cửa ${r.dock || "Dock"}` : `Cửa ${r.dock || "Dock"}`,
    orig_doc_no: `Đơn mua hàng số ${r.po_no} & Biên bản từ chối số ${r.rej_no}`,
    warehouse_loc: `Kho Tổng StockOps (Cửa tiếp nhận ${r.dock || "Dock"} - Hoàn trả NCC)`,
    reason: r.reason || "Hàng giao không đạt tiêu chuẩn đối chiếu PO / bao bì hư hỏng tại cửa nhập",
    attached_docs: `01 Biên bản từ chối tại Dock số ${r.rej_no}${r.measured_temp != null ? ` (nhiệt độ đo ${r.measured_temp}°C)` : ""}`,
    created_name: r.created_by || me?.name || "Bộ phận Tiếp nhận",
    created_at: r.created_at || today(),
    items: [{
      sku: r.sku,
      product_name: r.product_name,
      unit: r.unit || "Thùng",
      doc_qty: r.qty_rejected,
      actual_qty: r.qty_rejected,
      unit_price: price,
    }],
    total_amount: (Number(r.qty_rejected) || 0) * price,
  };
}

function poOpenRejectPth(rejId) {
  const v = rejToPth(rejId);
  if (v) openPthModal(v);
}

function poViewSupPth(id) {
  const v = supRets.find((x) => x.id === id);
  if (v) openPthModal(v);
}

function poPrintSupPth(id) {
  const v = supRets.find((x) => x.id === id);
  if (v) printPthSlip(v);
}

// Hộp thoại Lập Phiếu Trả Hàng — Xuất trả lại Nhà cung cấp nhiều dòng mặt hàng (Mẫu số: 04 - TH)
async function poCreateSupReturnModal() {
  if (!prods.length) prods = await api("/products");
  const prodMap = Object.fromEntries(prods.map((p) => [p.id, p]));
  let hdr = {
    partner_name: prods[0]?.supplier || "NCC Thực Phẩm Á Châu",
    contact_person: "Đại diện giao nhận NCC",
    contact_phone: "Bộ phận Công nợ & Đổi trả NCC",
    orig_doc_no: pos[0] ? `Đơn mua hàng số ${pos[0].po_no}` : "Phiếu nhập / Đơn mua hàng gốc",
    reason: "Xuất trả lại Nhà cung cấp các thùng hàng phát hiện lỗi quy cách / móp vỡ bao bì qua đối chiếu kiểm nhận",
  };
  let lines = prods.length ? [{ product_id: prods[0].id, doc_qty: 5, actual_qty: 5 }] : [];

  const draw = () => {
    const trs = lines.map((ln, idx) => {
      const p = prodMap[ln.product_id] || {};
      const amt = (Number(ln.actual_qty) || 0) * (Number(p.price) || 0);
      return `<tr>
        <td class="c">${idx + 1}</td>
        <td><select data-sr-pid="${idx}" style="min-height:32px;padding:4px 8px">
          ${prods.map((x) => `<option value="${x.id}" ${x.id === ln.product_id ? "selected" : ""}>${esc(x.sku)} — ${esc(x.name)} (${esc(x.supplier || "")})</option>`).join("")}
        </select></td>
        <td class="c">${esc(p.unit || "thùng")}</td>
        <td style="width:96px"><input type="number" min="1" data-sr-doc="${idx}" value="${ln.doc_qty}" required></td>
        <td style="width:96px"><input type="number" min="1" data-sr-act="${idx}" value="${ln.actual_qty}" required></td>
        <td class="r">${num(p.price || 0)}</td>
        <td class="r"><b data-sr-amt="${idx}">${num(amt)}</b></td>
        <td class="c">${lines.length > 1 ? `<button type="button" class="btn sm ghost" data-sr-del="${idx}">✕</button>` : ""}</td>
      </tr>`;
    }).join("");
    const totAmt = lines.reduce((s, ln) => s + (Number(ln.actual_qty) || 0) * (Number(prodMap[ln.product_id]?.price) || 0), 0);

    openModal(`<div class="head card-head" style="margin-bottom:6px">
        <h2>Lập Phiếu Trả Hàng — Xuất trả lại Nhà cung cấp (Mẫu số: 04 - TH)</h2>
        <span class="tag warn">Nợ: 331 / Có: 1561 · Xuất trả NCC</span>
      </div>
      <form id="supRetForm">
        <div class="form-grid">
          <label>Tên đối tác (Nhà cung cấp nhận lại hàng)
            <input id="srPartner" value="${esc(hdr.partner_name)}" required>
          </label>
          <label>Theo Hóa đơn / Đơn PO gốc số
            <input id="srOrig" value="${esc(hdr.orig_doc_no)}" required>
          </label>
          <label>Người nhận hàng (Tài xế / Đại diện NCC)
            <input id="srPerson" value="${esc(hdr.contact_person)}" required>
          </label>
          <label>SĐT / Biển số xe / Bộ phận
            <input id="srPhone" value="${esc(hdr.contact_phone)}">
          </label>
          <label class="full">Lý do xuất trả Nhà cung cấp
            <input id="srReason" value="${esc(hdr.reason)}" required>
          </label>
        </div>

        <div style="display:flex;justify-content:space-between;align-items:center;margin:6px 0">
          <b>Danh mục mặt hàng xuất trả NCC (${lines.length} dòng)</b>
          <button type="button" class="btn sm ghost" id="btnAddSupLine">+ Thêm dòng mặt hàng</button>
        </div>
        <div class="scroll">
          <table class="pnk-tbl">
            <thead>
              <tr>
                <th style="width:36px">STT</th><th>Mặt hàng (SKU &amp; Tên quy cách)</th><th style="width:60px">ĐVT</th>
                <th style="width:96px">SL chứng từ</th><th style="width:96px">Thực trả</th><th style="width:92px">Đơn giá</th><th style="width:110px">Thành tiền</th><th style="width:36px"></th>
              </tr>
            </thead>
            <tbody>${trs}</tbody>
          </table>
        </div>
        <div class="pnk-foot" id="srLiveSum" style="padding:8px 12px;background:var(--bg);border:1px solid var(--line);border-radius:var(--r-xs)">
          Tổng tiền hàng trả NCC: <b>${num(totAmt)} VNĐ</b> (<i>${esc(tienBangChu(totAmt).replace(/\.$/, "./."))}</i>)
        </div>
        <div class="acts" style="margin-top:12px">
          <button type="button" class="btn ghost" onclick="closeModal()">Hủy</button>
          <button class="btn ok">Lập &amp; Mở Phiếu Trả Hàng (Mẫu 04 - TH)</button>
        </div>
      </form>`);
    document.querySelector("#modal .box").classList.add("xwide");

    const sync = () => {
      hdr.partner_name = document.getElementById("srPartner")?.value ?? hdr.partner_name;
      hdr.orig_doc_no = document.getElementById("srOrig")?.value ?? hdr.orig_doc_no;
      hdr.contact_person = document.getElementById("srPerson")?.value ?? hdr.contact_person;
      hdr.contact_phone = document.getElementById("srPhone")?.value ?? hdr.contact_phone;
      hdr.reason = document.getElementById("srReason")?.value ?? hdr.reason;
      lines.forEach((ln, idx) => {
        const pEl = document.querySelector(`[data-sr-pid="${idx}"]`);
        const dEl = document.querySelector(`[data-sr-doc="${idx}"]`);
        const aEl = document.querySelector(`[data-sr-act="${idx}"]`);
        if (pEl) ln.product_id = parseInt(pEl.value, 10);
        if (dEl) ln.doc_qty = Math.max(1, parseInt(dEl.value, 10) || 1);
        if (aEl) ln.actual_qty = Math.max(1, parseInt(aEl.value, 10) || 1);
        const amtEl = document.querySelector(`[data-sr-amt="${idx}"]`);
        if (amtEl) amtEl.textContent = num(ln.actual_qty * (Number(prodMap[ln.product_id]?.price) || 0));
      });
      const tot = lines.reduce((s, ln) => s + ln.actual_qty * (Number(prodMap[ln.product_id]?.price) || 0), 0);
      const sumEl = document.getElementById("srLiveSum");
      if (sumEl) sumEl.innerHTML = `Tổng tiền hàng trả NCC: <b>${num(tot)} VNĐ</b> (<i>${esc(tienBangChu(tot).replace(/\.$/, "./."))}</i>)`;
    };

    document.querySelectorAll("[data-sr-pid]").forEach((el) => { el.onchange = () => { sync(); draw(); }; });
    document.querySelectorAll("[data-sr-doc], [data-sr-act]").forEach((el) => { el.oninput = sync; });
    document.querySelectorAll("[data-sr-del]").forEach((btn) => {
      btn.onclick = () => { sync(); lines.splice(parseInt(btn.dataset.srDel, 10), 1); draw(); };
    });
    document.getElementById("btnAddSupLine").onclick = () => {
      sync();
      const used = new Set(lines.map((x) => x.product_id));
      const nextP = prods.find((p) => !used.has(p.id)) || prods[0];
      if (nextP) { lines.push({ product_id: nextP.id, doc_qty: 2, actual_qty: 2 }); draw(); }
    };
    document.getElementById("supRetForm").onsubmit = async (e) => {
      e.preventDefault();
      sync();
      try {
        const res = await api("/returns", "POST", { ...hdr, return_type: "supplier_out", items: lines });
        closeModal();
        toast(`Đã lập Phiếu Trả Hàng ${res.pth_no}`);
        await window.route();
        poViewSupPth(res.id);
      } catch (err) { toast(err.message, false); }
    };
  };
  draw();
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
      const opt = (o.dock_opts?.[0]);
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
  if (task === "cv4") return o.plan_status !== "arrived" ? `<div class="ws-actions"><button class="btn sm" onclick="poArrive(${o.id})">Cấp thẻ cổng</button>${back("cv3", "CV3")}</div>` : `<div class="ws-actions">${can("vision.scan") ? `<button class="btn sm ghost" onclick="poScan()">Quét nhãn / phiếu nhận</button>` : ""}<button class="btn sm ok" onclick="poRecv(${o.id})">Đối chiếu PO &amp; Nhận tại Dock</button><button class="btn sm red" onclick="poRejectModal(${o.id})">Từ chối tại Dock</button>${back("cv3", "CV3")}</div>`;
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
  const [q, posResult, rejsResult, aiRes, recRes, supRetRes] = await Promise.allSettled([
    api("/inbound/workstation/queue"), api("/pos"), api("/pos/rejections"),
    api("/ai/inbound/analysis"), api("/ai/recommendations"),
    can("ret.manage") ? api("/returns?type=supplier_out") : Promise.resolve([]),
  ]);
  if (q.status === "rejected") throw q.reason;
  workstationQueue = q.value.items || [];
  pos = posResult.status === "fulfilled" ? posResult.value : [];
  rejs = rejsResult.status === "fulfilled" ? rejsResult.value : [];
  supRets = supRetRes.status === "fulfilled" ? (supRetRes.value || []) : [];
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
  const pendDisc = o.pending_disc;
  const discBanner = pendDisc ? `<div class="callout bad"><b>⚠ CẢNH BÁO ĐỐI CHIẾU LỆCH PO (${esc(pendDisc.disc_no)}):</b> Phát hiện ${(pendDisc.mismatches || []).length} chỉ tiêu không trùng khớp Phiếu Mua Hàng (thực giao ${num(pendDisc.actual_qty)}/${num(pendDisc.po_qty)} ${esc(o.unit || "thùng")}, hỏng ${num(pendDisc.dmg_qty)}). Hồ sơ đã chuyển sang <b>Nhóm 2 (Lưu kho)</b> thẩm định và ra quyết định cuối cùng.</div>` : "";
  const issues = discBanner || (o.status === "pending" && (!workstation.order.asn_no || !workstation.order.asn_exp || !workstation.order.dock)
    ? `<div class="callout warn">PO còn điều kiện cần xử lý trước khi hoàn tất bước hiện tại.</div>` : `<div class="callout ok">Không có cảnh báo blocking từ workflow hiện tại. ${o.status === "received" ? "Hàng đã tiếp nhận tại Dock và bàn giao Nhóm 2 (Lưu kho) bố trí kệ." : ""}</div>`);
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
  const endActions = `<div class="ws-end-actions"><button class="btn sm ghost" onclick="poPrint(${o.id})">In phiếu & Tem</button><button class="btn sm ghost" onclick="poPrintSlip(${o.id})">In Phiếu nhập 01-VT</button><button class="btn sm ghost" onclick="poExport(${o.id})">Xuất thông tin PO</button>${poRejs.length ? `<button class="btn sm ghost" onclick="poPrintReject(${poRejs[0].id})">In biên bản RTV</button><button class="btn sm ghost" onclick="poOpenRejectPth(${poRejs[0].id})">Phiếu trả NCC 04-TH</button>` : ""}</div>`;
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
  </div>
  <div class="card" style="margin-top:16px">
    <div class="head card-head">
      <div><h2>Biên bản Từ chối tại Dock (RTV: ${rejs.length}) &amp; Phiếu Trả Hàng NCC (Mẫu 04 - TH: ${supRets.length})</h2>
        <p class="sub">Đối chiếu &amp; lập biểu mẫu hoàn trả hàng cho Nhà cung cấp (Nợ 331 / Có 1561)</p></div>
      ${can("ret.manage") ? `<button class="btn sm ghost" onclick="poCreateSupReturnModal()">+ Lập Phiếu Trả Hàng NCC (Mẫu 04 - TH)</button>` : ""}
    </div>
    ${rejs.length ? table(["Số RTV", "PO / NCC", "Loại & SL", "Lý do hiện trường", "Biểu mẫu*"], rejs.slice(0, 12).map((r) => `<tr>
      <td><b>${esc(r.rej_no)}</b><small>${dmyt(r.created_at)}</small></td>
      <td><b>${esc(r.po_no)}</b> · ${esc(r.sku)}<small>${esc(r.supplier || "-")}</small></td>
      <td><span class="tag ${r.kind === "full" ? "bad" : "warn"}">${r.kind === "full" ? "Từ chối toàn bộ" : "Trả 1 phần hỏng"}</span><small>Trả NCC: <b>${num(r.qty_rejected)}</b> · Nhập: ${num(r.qty_accepted)}</small></td>
      <td>${r.measured_temp != null ? `<b>${r.measured_temp}°C</b> · ` : ""}${esc(r.reason)}</td>
      <td class="r"><div class="tools" style="justify-content:flex-end"><button class="btn sm ghost" onclick="poPrintReject(${r.id})">Biên bản RTV</button><button class="btn sm ghost" onclick="poOpenRejectPth(${r.id})">Mẫu 04-TH</button></div></td>
    </tr>`).join("")) : `<p class="sub" style="margin:0 0 10px">Chưa có biên bản từ chối tại Dock nào.</p>`}
    ${supRets.length ? `<h3 style="margin:14px 0 8px">Phiếu Trả Hàng xuất trả Nhà cung cấp đã lập (Mẫu số: 04 - TH)</h3>` + table(["Số phiếu", "Nhà cung cấp", "Chứng từ gốc & Lý do", "Tổng tiền*", ""], supRets.slice(0, 12).map((v) => `<tr>
      <td><b>${esc(v.pth_no)}</b><small>${dmyt(v.created_at)}</small></td>
      <td><b>${esc(v.partner_name)}</b><small>${esc(v.contact_person || "-")}</small></td>
      <td>${esc(v.orig_doc_no || "-")}<small>${esc(v.reason)}</small></td>
      <td class="r"><b>${num(v.total_amount)} đ</b><small>${(v.items || []).length} dòng · ${num(v.total_actual_qty)} thùng</small></td>
      <td class="r"><div class="tools" style="justify-content:flex-end"><button class="btn sm ghost" onclick="poViewSupPth(${v.id})">Xem phiếu</button><button class="btn sm ghost" onclick="poPrintSupPth(${v.id})">In 04-TH</button></div></td>
    </tr>`).join("")) : ""}
  </div>`;
}

Object.assign(window, { inbTab, inbGoNext, inbRefreshKvis, inbRecDecision, inbAskKvis, wsChoose, wsDraftInput, wsFilterQueue, wsAskKvis, wsToggleKvis, wsRewind, poScan, poAdd, poFillSample, poDownloadTemplate, poRunParse, poSaveParsed, poAsnEdit, poPickOpt, poScheduleModal, poArrive, poRecv, poRejectModal, poPrint, poPrintSlip, poPrintReject, poOpenRejectPth, poCreateSupReturnModal, poViewSupPth, poPrintSupPth, poExport });

export const page = { perm: ["po.view"], id: "inb", name: "Nhập hàng", desc: "Chứng từ, lịch xe, nhận lô", icon: "inb", render, wide: true, after: () => { wsRenderKvisMessages(); } };
