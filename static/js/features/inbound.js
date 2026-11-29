// Feature: Nhập hàng - PO và nhận hàng theo lô (tích hợp quét nhãn/phiếu nhập bằng CV).
import { api, can, table, form, toast, dmy, num, esc, today } from "../core.js";
import { openScanModal } from "./vision.js";

let pos = []; // giữ danh sách PO để nút "Nhận hàng" lấy lại thông tin

// Vẽ bảng PO: trạng thái chờ nhận / đã nhận, nút nhận hàng cho PO đang chờ
async function render() {
  pos = await api("/pos");
  const body = pos.map((o) => `<tr><td><b>${o.po_no}</b></td><td>${esc(o.sku)} ${esc(o.name)}<small>${esc(o.supplier)}</small></td>
    <td class="r">${num(o.qty)}</td><td>${dmy(o.eta)}</td>
    <td>${o.status === "pending" ? `<span class="tag warn">Chờ nhận</span>` : `<span class="tag ok">Đã nhận ${num(o.recv)}</span>${o.dmg ? ` <span class="tag bad">Hỏng ${o.dmg}</span>` : ""}`}</td>
    <td class="r">${o.status === "pending" && can("po.receive") ? `<button class="btn sm" onclick="poRecv(${o.id})">Nhận hàng</button>` : ""}</td></tr>`).join("");
  const scanBtn = can("vision.scan") && (can("po.receive") || can("po.create"))
    ? `<button class="btn ghost" onclick="poScan()">Quét nhãn / Phiếu nhập (CV)</button>`
    : "";
  return `<div class="head"><div><h1>Nhập hàng</h1><p class="sub">Nhận hàng sẽ tạo lô mới và cộng tồn kho</p></div>
    <div class="tools">${scanBtn}${can("po.create") ? `<button class="btn" onclick="poAdd()">Tạo PO</button>` : ""}</div></div>
    <div class="card">${table(["PO", "Sản phẩm", "SL đặt*", "Ngày đến", "Trạng thái", ""], body)}</div>`;
}

// Quét ảnh nhãn thùng hoặc phiếu nhập -> tự tìm PO đang chờ của SKU đó và mở form điền sẵn
function poScan() {
  openScanModal((res) => {
    const p = res.product;
    const x = res.extracted || {};
    if (!p) {
      return toast("Chưa khớp được SKU chính xác từ ảnh — hãy thử chụp rõ hơn", false);
    }
    const pending = pos.filter((o) => o.status === "pending" && o.product_id === p.id);
    const exactPo = x.po_no ? pending.find((o) => o.po_no.toUpperCase() === x.po_no.toUpperCase()) : null;
    const target = exactPo || pending[0];
    if (target && can("po.receive")) {
      toast(`Đã nhận diện ${p.sku} — mở nhận hàng ${target.po_no}`);
      return poRecv(target.id, x);
    }
    if (can("po.create")) {
      toast(`${p.sku} chưa có PO chờ nhận — mở tạo PO mới`);
      return poAdd(p.id, x.qty);
    }
    toast(`Đã nhận diện ${p.sku} — ${p.name} (không có PO đang chờ)`);
  });
}

// Mở form tạo PO mới (chọn sản phẩm, số lượng, ngày dự kiến đến)
async function poAdd(prePid, preQty) {
  const products = await api("/products");
  const opts = products.map((p) => [p.id, p.sku + " " + p.name]);
  if (prePid) opts.sort((a, b) => (a[0] === prePid ? -1 : b[0] === prePid ? 1 : 0));
  form("Tạo đơn mua hàng (PO)", [
    { k: "product_id", label: "Sản phẩm", opts },
    { k: "qty", label: "Số lượng đặt (thùng)", type: "number", val: preQty || 100 },
    { k: "eta", label: "Ngày dự kiến đến", type: "date", val: today(), opt: 1 },
  ], (v) => api("/pos", "POST", v));
}

// Mở form nhận hàng cho 1 PO: nhập số lô, hạn dùng, số lượng đạt và số lượng hỏng
function poRecv(id, pre = {}) {
  const o = pos.find((x) => x.id === id);
  form("Nhận hàng " + o.po_no + " (" + o.sku + ")", [
    { k: "batch_no", label: "Số lô (Batch)", val: pre.batch_no || ("L" + Date.now().toString().slice(-5)) },
    { k: "exp", label: "Hạn sử dụng", type: "date", val: pre.exp || today() },
    { k: "qty", label: "Số lượng đạt (thùng)", type: "number", val: pre.qty || o.qty },
    { k: "dmg", label: "Số lượng hỏng (không nhập kho)", type: "number", val: 0 },
  ], (v) => api(`/pos/${id}/receive`, "POST", v), "Nhận vào kho");
}
Object.assign(window, { poAdd, poRecv, poScan });

export const page = { perm: ["po.view"], id: "inb", name: "Nhập hàng", desc: "PO và nhận hàng theo lô", icon: "inb", render };
