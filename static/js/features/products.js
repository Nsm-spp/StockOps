// Feature: SKU Master - danh mục sản phẩm.
import { api, can, table, form, confirmBox, STORE, num, esc } from "../core.js";
import { openScanModal } from "./vision.js";

let ps = []; // giữ tạm danh sách để các nút dùng lại

// Vẽ danh mục sản phẩm kèm ô tìm kiếm, bộ lọc loại kho và nút thêm / xóa
async function render() {
  ps = await api("/products");
  // Thuộc tính FMCG (mã vạch, nhiệt độ, quy cách, hạn dùng, ABC, QC) có thể trống với SKU thêm tay trên web
  const body = ps.map((p) => `<tr data-q="${esc((p.sku + " " + (p.barcode || "") + " " + p.name + " " + p.cat + " " + p.storage).toLowerCase())}">
    <td><b>${esc(p.sku)}</b>${p.barcode ? `<small>${esc(p.barcode)}</small>` : ""}</td>
    <td>${esc(p.name)}<small>${esc(p.supplier)}</small></td><td>${esc(p.cat)}</td>
    <td><span class="tag info">${STORE[p.storage]}</span>${p.tmin != null && p.tmax != null ? `<small>${p.tmin}…${p.tmax}°C</small>` : ""}</td>
    <td class="r">${p.pack ? num(p.pack) + " ĐV" : ""}${p.dims ? `<small>${esc(p.dims)} cm</small>` : ""}</td>
    <td class="r">${p.shelf ? num(p.shelf) + " ngày" : ""}${p.fefo != null ? `<small>báo trước ${p.fefo} ngày</small>` : ""}</td>
    <td>${p.abc ? `<span class="tag">${esc(p.abc)}</span>` : ""}${p.qc ? ` <span class="tag warn">QC</span>` : ""}</td>
    <td class="r">${num(p.price)}</td><td class="r">${num(p.safety)}</td>
    <td class="r">${num(p.stock)}</td><td class="r">${can("sku.edit") ? `<button class="btn sm ghost" onclick="skuDel(${p.id})">Xóa</button>` : ""}</td></tr>`).join("");
  return `<div class="head"><div><h1>Danh mục SKU</h1><p class="sub">${ps.length} sản phẩm</p></div>
    <div class="tools"><input placeholder="Tìm mã, mã vạch, tên" oninput="skuFind()" id="q">
      <select id="st" onchange="skuFind()"><option value="">Mọi loại kho</option>${Object.entries(STORE).map(([k, v]) => `<option value="${k}">${v}</option>`).join("")}</select>
      ${can("sku.edit") ? `<button class="btn ghost" onclick="skuAddFromVision()">Thêm SKU bằng CV</button><button class="btn" onclick="skuAdd()">Thêm SKU</button>` : ""}</div></div>
    <div class="card">${table(["SKU", "Tên", "Nhóm", "Loại kho", "Quy cách*", "Hạn dùng*", "ABC giá trị", "Giá vốn*", "Tồn an toàn*", "Tồn*", ""], body)}</div>`;
}

// Lọc ngay trên trình duyệt: ẩn dòng không khớp từ khóa / loại kho
function skuFind() {
  const q = document.getElementById("q").value.toLowerCase(), st = document.getElementById("st").value;
  document.querySelectorAll("tbody tr").forEach((tr) => (tr.hidden = !(tr.dataset.q.includes(q) && tr.dataset.q.includes(st))));
}

// Mở form thêm sản phẩm mới
function skuAdd(pre = {}) {
  form("Thêm sản phẩm", [
    { k: "sku", label: "Mã SKU", val: pre.sku || "SKU-0" + (ps.length + 1) }, { k: "name", label: "Tên sản phẩm", val: pre.name || "" },
    { k: "barcode", label: "Mã vạch", val: pre.barcode || "", opt: 1 },
    { k: "cat", label: "Nhóm hàng", opt: 1 }, { k: "storage", label: "Loại kho", opts: Object.entries(STORE) },
    { k: "price", label: "Giá vốn (đ/thùng)", type: "number", val: 100000 }, { k: "safety", label: "Tồn an toàn", type: "number", val: 50 },
    { k: "supplier", label: "Nhà cung cấp", opt: 1 },
  ], (v) => api("/products", "POST", v));
}

function skuAddFromVision() {
  if (!can("sku.edit") || !can("vision.scan")) return;
  openScanModal((result) => {
    const x = result.extracted || {};
    const existing = result.product;
    if (existing) {
      return toast(`SKU ${existing.sku} đã có trong danh mục — không tạo trùng`, false);
    }
    if (!x.product_name && !x.sku && !x.barcode) {
      return toast("CV chưa đọc được mã hoặc tên sản phẩm để tạo SKU", false);
    }
    const generatedSku = x.sku || (x.barcode ? `EAN-${x.barcode}` : `SKU-CV-${Date.now().toString().slice(-6)}`);
    skuAdd({ sku: generatedSku, name: x.product_name || "", barcode: x.barcode || "" });
  });
}
// Hỏi xác nhận rồi xóa sản phẩm (server từ chối nếu còn tồn kho hoặc đơn hàng)
const skuDel = (id) => confirmBox("Xóa sản phẩm này?", () => api("/products/" + id, "DELETE"));
Object.assign(window, { skuFind, skuAdd, skuAddFromVision, skuDel }); // cho onclick trong HTML gọi được

export const page = { perm: ["sku.view"], id: "sku", name: "Danh mục SKU", desc: "Sản phẩm và tồn an toàn", icon: "sku", render };
