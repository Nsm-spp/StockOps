// Feature: Computer Vision - Quét ảnh nhãn/thùng hàng nhận diện mã SKU.
import { api, can, form, toast, table, openModal, closeModal, STORE, dmy, num, esc, today } from "../core.js";

let stream = null;      // luồng camera đang bật (nếu có)
let history = [];       // lịch sử quét trong phiên hiện tại
let lastPreview = "";   // ảnh preview gần nhất
let lastRes = null;     // kết quả quét gần nhất để các nút thao tác nhanh dùng lại

// Dừng camera khi tắt hoặc chuyển sang trang khác
function stopCam(prefix = "cv") {
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  const v = document.getElementById(prefix + "Video");
  if (v) { v.srcObject = null; v.hidden = true; }
  const cap = document.getElementById(prefix + "CapBtn");
  const tog = document.getElementById(prefix + "CamBtn");
  if (cap) cap.hidden = true;
  if (tog) tog.textContent = "Bật Camera";
}
window.addEventListener("hashchange", () => { stopCam("cv"); stopCam("mcv"); });

// Nén ảnh từ <video> hoặc <img> xuống tối đa 1024px (JPEG 0.82) để gửi nhanh & dưới 3MB
function compressToJpeg(src, w, h) {
  const max = 1024;
  const scale = Math.min(1, max / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * scale));
  const ch = Math.max(1, Math.round(h * scale));
  const c = document.createElement("canvas");
  c.width = cw;
  c.height = ch;
  c.getContext("2d").drawImage(src, 0, 0, cw, ch);
  return c.toDataURL("image/jpeg", 0.82);
}

// Bật / tắt Webcam hoặc Camera sau điện thoại
async function toggleCam(prefix = "cv", previewId = "cvPreview") {
  if (stream) return stopCam(prefix);
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return toast("Trình duyệt không hỗ trợ camera (hoặc cần HTTPS/localhost)", false);
  }
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
    const v = document.getElementById(prefix + "Video");
    const img = document.getElementById(previewId);
    v.srcObject = stream;
    v.hidden = false;
    if (img) img.hidden = true;
    document.getElementById(prefix + "CapBtn").hidden = false;
    document.getElementById(prefix + "CamBtn").textContent = "Tắt Camera";
  } catch (e) {
    toast("Không mở được camera: " + e.message, false);
  }
}

const cvToggleCam = () => toggleCam("cv", "cvPreview");

// Chụp khung hình hiện tại từ camera và gửi nhận diện
async function cvCapture() {
  const v = document.getElementById("cvVideo");
  if (!stream || !v || !v.videoWidth) return toast("Camera chưa sẵn sàng", false);
  await runScan(compressToJpeg(v, v.videoWidth, v.videoHeight));
}

// Đọc file ảnh người dùng chọn / chụp từ điện thoại
function readUpload(input, cb) {
  const f = input.files && input.files[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => cb(compressToJpeg(img, img.naturalWidth, img.naturalHeight));
    img.onerror = () => toast("Không đọc được file ảnh", false);
    img.src = reader.result;
  };
  reader.readAsDataURL(f);
  input.value = "";
}
const cvUpload = (input) => readUpload(input, runScan);

// Gửi ảnh lên backend /api/vision/scan và hiển thị kết quả
async function runScan(dataUrl) {
  stopCam("cv");
  lastPreview = dataUrl;
  const pv = document.getElementById("cvPreview");
  const out = document.getElementById("cvOut");
  if (pv) { pv.src = dataUrl; pv.hidden = false; }
  if (out) out.innerHTML = `<div class="card"><p class="sub">Đang phân tích ảnh bằng AI Vision...</p></div>`;

  try {
    const res = await api("/vision/scan", "POST", { image: dataUrl });
    history.unshift({ ts: new Date().toLocaleTimeString("vi-VN"), res });
    if (history.length > 8) history.pop();
    renderResult(res);
    renderHistory();
  } catch (e) {
    if (out) out.innerHTML = `<div class="card"><span class="tag bad">Lỗi nhận diện</span><p>${esc(e.message)}</p></div>`;
    toast(e.message, false);
  }
}

// Mở hộp thoại Nhận / Từ chối hàng kèm Phiếu nhập kho 01-VT ngay trên trang Quét SKU
async function cvQuickRecv(poId) {
  if (!lastRes || !lastRes.product) return;
  const x = lastRes.extracted || {};
  try {
    const [allPos, { openRecvModal }] = await Promise.all([api("/pos"), import("./inbound.js")]);
    const fullPo = allPos.find((o) => o.id === poId);
    if (!fullPo) return toast("Không tìm thấy PO đang chờ nhận", false);
    openRecvModal(fullPo, x, "accept");
  } catch (e) { toast(e.message, false); }
}

// Mở form lập Phiếu Yêu cầu Đặt hàng gửi Bộ phận Mua hàng (Kho không tự lên đơn PO)
function cvQuickPr() {
  if (!lastRes || !lastRes.product) return;
  const x = lastRes.extracted || {};
  const p = lastRes.product;
  const d2 = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
  form("Lập yêu cầu đặt hàng cho " + p.sku + " (chuyển Bộ phận Mua hàng)", [
    { k: "product_id", label: "Sản phẩm đề xuất mua", opts: [[p.id, p.sku + " — " + p.name]] },
    { k: "qty", label: "Số lượng đề xuất mua (thùng)", type: "number", val: x.qty || Math.max(20, p.safety || 50) },
    { k: "needed_date", label: "Ngày cần hàng về kho", type: "date", val: d2 },
    { k: "item_note", label: "Lý do / Ghi chú gửi Bộ phận Mua hàng", val: "Đề xuất bổ sung tồn kho sau kiểm tra thực tế (CV)" },
  ], (v) => api("/storage/purchase-requests", "POST", v), "Lập phiếu yêu cầu đặt hàng");
}

// Vẽ kết quả OCR + thông tin SKU khớp trong DB + các thao tác kho
function renderResult(res) {
  lastRes = res;
  const out = document.getElementById("cvOut");
  if (!out) return;
  const x = res.extracted || {};
  const confTag = x.confidence === "high" ? "ok" : x.confidence === "medium" ? "warn" : "bad";
  const ocrHtml = `<div class="card" style="margin-bottom:12px">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
      <b>Thông tin trích xuất (OCR)</b>
      <span><span class="tag ${confTag}">Độ tin cậy: ${esc(x.confidence)}</span> <small class="sub">${esc(res.model)}</small></span>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;margin-top:10px">
      <div><small class="sub">Mã SKU đọc được</small><div><b>${esc(x.sku || "—")}</b></div></div>
      <div><small class="sub">Mã vạch</small><div><b>${esc(x.barcode || "—")}</b></div></div>
      <div><small class="sub">Số lô (Batch)</small><div><b>${esc(x.batch_no || "—")}</b></div></div>
      <div><small class="sub">Hạn sử dụng</small><div><b>${x.exp ? esc(x.exp) : "—"}</b></div></div>
      ${x.po_no ? `<div><small class="sub">Mã PO</small><div><b>${esc(x.po_no)}</b></div></div>` : ""}
      ${x.qty ? `<div><small class="sub">Số lượng</small><div><b>${num(x.qty)} thùng</b></div></div>` : ""}
    </div>
    ${x.product_name ? `<div style="margin-top:8px"><small class="sub">Tên đọc được:</small> ${esc(x.product_name)}</div>` : ""}
    ${x.raw_text ? `<div style="margin-top:4px"><small class="sub">Chữ thô: ${esc(x.raw_text)}</small></div>` : ""}
  </div>`;

  let matchHtml = "";
  const p = res.product;
  if (p) {
    const bRows = (res.batches || []).map((b) => `<tr>
      <td><b>${esc(b.batch_no)}</b></td><td>${esc(b.zone || "")}${b.bin ? " · Ô " + b.bin : ""}</td>
      <td>${b.exp ? dmy(b.exp) : "—"}</td><td class="r">${num(b.qty)}</td><td class="r">${num(b.reserved)}</td>
    </tr>`).join("");
    const poBtns = can("po.receive") && (res.pending_pos || []).length
      ? res.pending_pos.map((o) => `<button class="btn sm" onclick="cvQuickRecv(${o.id})">Nhận ${esc(o.po_no)} (${num(o.qty)} thùng)</button>`).join(" ")
      : "";
    const createPrBtn = can("inv.adjust") ? `<button class="btn sm ghost" onclick="cvQuickPr()">Đề xuất mua hàng</button>` : "";
    const poHtml = (res.pending_pos || []).length
      ? `<p class="sub" style="margin-top:10px">PO đang chờ nhận: ${res.pending_pos.map((o) => `<b>${esc(o.po_no)}</b> (${num(o.qty)} thùng, ETA ${o.eta ? dmy(o.eta) : "—"})`).join(", ")}</p>`
      : "";
    matchHtml = `<div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <div><span class="tag ok">Khớp theo ${esc(res.match_type)}</span> <b style="font-size:1.05rem">${esc(p.sku)} — ${esc(p.name)}</b></div>
        <div class="tools">${poBtns} ${createPrBtn} <a class="btn sm ghost" href="#/sku">SKU</a> <a class="btn sm ghost" href="#/inv">Tồn kho</a></div>
      </div>
      <p class="sub" style="margin:6px 0 10px">${esc(p.cat || "")} · <span class="tag info">${STORE[p.storage] || esc(p.storage)}</span> · Tồn hiện tại: <b>${num(p.stock)}</b> ${esc(p.unit || "thùng")} (An toàn: ${num(p.safety)})</p>
      ${bRows ? table(["Số lô", "Vị trí", "Hạn dùng", "Tồn*", "Đang giữ*"], bRows) : `<p class="sub">Hiện chưa có lô hàng nào còn tồn.</p>`}
      ${poHtml}
    </div>`;
  } else if ((res.candidates || []).length) {
    const cRows = res.candidates.map((c) => `<tr>
      <td><b>${esc(c.sku)}</b></td><td>${esc(c.name)}</td>
      <td><span class="tag info">${STORE[c.storage] || esc(c.storage)}</span></td><td class="r">${num(c.stock)}</td>
    </tr>`).join("");
    matchHtml = `<div class="card"><span class="tag warn">Chưa khớp chính xác — Gợi ý gần đúng</span>
      <div style="margin-top:8px">${table(["SKU", "Tên sản phẩm", "Loại kho", "Tồn*"], cRows)}</div></div>`;
  } else {
    matchHtml = `<div class="card"><span class="tag bad">Không tìm thấy SKU khớp trong hệ thống</span>
      <p class="sub" style="margin-top:6px">Hãy chụp rõ hơn phần mã SKU (vd SKU-001), mã vạch hoặc tên sản phẩm trên thùng hàng.</p></div>`;
  }
  out.innerHTML = ocrHtml + matchHtml;
}

function renderHistory() {
  const el = document.getElementById("cvHist");
  if (!el) return;
  if (!history.length) { el.innerHTML = ""; return; }
  const rows = history.map((h, i) => `<tr>
    <td>${esc(h.ts)}</td>
    <td><b>${esc((h.res.product && h.res.product.sku) || (h.res.extracted && h.res.extracted.sku) || "—")}</b></td>
    <td>${esc((h.res.product && h.res.product.name) || (h.res.extracted && h.res.extracted.product_name) || "Không rõ")}</td>
    <td class="r"><button class="btn sm ghost" onclick="cvShowHist(${i})">Xem lại</button></td>
  </tr>`).join("");
  el.innerHTML = `<div class="card" style="margin-top:12px"><b>Lịch sử quét trong phiên</b>
    <div style="margin-top:8px">${table(["Giờ", "SKU", "Sản phẩm", ""], rows)}</div></div>`;
}

function cvShowHist(i) {
  if (history[i]) renderResult(history[i].res);
}

// Mở hộp thoại quét ảnh tái sử dụng cho các trang khác (vd: Nhập hàng)
export function openScanModal(onDone) {
  stopCam("mcv");
  openModal(`<h2>Quét nhãn / Phiếu nhập (CV)</h2>
    <p class="sub">Chụp từ camera hoặc tải ảnh nhãn thùng / phiếu nhập để tự điền thông tin</p>
    <div class="tools" style="margin:10px 0">
      <button class="btn" id="mcvCamBtn">Bật Camera</button>
      <button class="btn" id="mcvCapBtn" hidden>Chụp &amp; Nhận diện</button>
      <label class="btn ghost" style="cursor:pointer">Tải ảnh lên<input type="file" id="mcvFile" accept="image/*" hidden></label>
    </div>
    <video id="mcvVideo" autoplay playsinline muted hidden style="width:100%;border-radius:8px;background:#111;max-height:300px;object-fit:contain"></video>
    <p id="mcvMsg" class="sub" style="margin-top:8px"></p>
    <div class="acts"><button type="button" class="btn ghost" id="mcvClose">Đóng</button></div>`);

  const runModalScan = async (dataUrl) => {
    stopCam("mcv");
    const msg = document.getElementById("mcvMsg");
    if (msg) msg.textContent = "Đang phân tích ảnh bằng AI Vision...";
    try {
      const res = await api("/vision/scan", "POST", { image: dataUrl });
      closeModal();
      onDone(res);
    } catch (e) {
      if (msg) msg.textContent = "Lỗi: " + e.message;
      toast(e.message, false);
    }
  };
  document.getElementById("mcvCamBtn").onclick = () => toggleCam("mcv", "mcvNone");
  document.getElementById("mcvCapBtn").onclick = () => {
    const v = document.getElementById("mcvVideo");
    if (!stream || !v || !v.videoWidth) return toast("Camera chưa sẵn sàng", false);
    runModalScan(compressToJpeg(v, v.videoWidth, v.videoHeight));
  };
  document.getElementById("mcvFile").onchange = (e) => readUpload(e.target, runModalScan);
  document.getElementById("mcvClose").onclick = () => { stopCam("mcv"); closeModal(); };
}

// Vẽ trang Quét SKU (CV)
async function render() {
  stopCam("cv");
  const st = await api("/vision/status").catch(() => ({ ready: false, model: "" }));
  const badge = st.ready
    ? `<span class="tag ok">Sẵn sàng (${esc(st.model)})</span>`
    : `<span class="tag bad">Chưa cấu hình LLM_API_KEY trong .env</span>`;
  return `<div class="head">
      <div><h1>Quét SKU (Computer Vision)</h1><p class="sub">Chụp nhãn thùng hàng hoặc tải ảnh lên để nhận diện mã SKU, số lô, hạn dùng</p></div>
      <div>${badge}</div>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px;align-items:start">
      <div class="card">
        <div class="tools" style="margin-bottom:10px">
          <button class="btn" id="cvCamBtn" onclick="cvToggleCam()">Bật Camera</button>
          <button class="btn" id="cvCapBtn" onclick="cvCapture()" hidden>Chụp &amp; Nhận diện</button>
          <label class="btn ghost" style="cursor:pointer">Tải ảnh lên<input type="file" accept="image/*" onchange="cvUpload(this)" hidden></label>
        </div>
        <video id="cvVideo" autoplay playsinline muted hidden style="width:100%;border-radius:8px;background:#111;max-height:360px;object-fit:contain"></video>
        <img id="cvPreview" src="${lastPreview}" ${lastPreview ? "" : "hidden"} alt="Ảnh quét SKU" style="width:100%;border-radius:8px;max-height:360px;object-fit:contain;border:1px solid var(--line, #e2e8f0)">
      </div>
      <div>
        <div id="cvOut"><div class="card empty"><p class="sub">Chưa có ảnh nào được quét. Bật Camera hoặc Tải ảnh lên để bắt đầu.</p></div></div>
        <div id="cvHist"></div>
      </div>
    </div>`;
}

Object.assign(window, { cvToggleCam, cvCapture, cvUpload, cvShowHist, cvQuickRecv, cvQuickPr });

export const page = { perm: ["vision.scan"], id: "cv", name: "Quét SKU (CV)", desc: "Nhận diện nhãn & mã SKU", icon: "scan", render };
