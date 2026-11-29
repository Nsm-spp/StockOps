// ===== APP: khởi động, gom các feature, trang chính =====
import { startRouter, icon, esc, api, can, setMe } from "./core.js";
import { page as dashboard } from "./features/dashboard.js";
import { page as products } from "./features/products.js";
import { page as inbound } from "./features/inbound.js";
import { page as layout } from "./features/layout.js";
import { page as inventory } from "./features/inventory.js";
import { page as picking } from "./features/picking.js";
import { page as shipping } from "./features/shipping.js";
import { page as analytics } from "./features/analytics.js";
import { page as collab } from "./features/collab.js";
import { page as vision } from "./features/vision.js";
import { loginPage, userBox } from "./features/auth.js";
import { mountChat } from "./chat.js";
import { mountAlerts } from "./alerts.js";
import { mountClimate } from "./climate.js";

// Danh sách chức năng. Thêm feature mới: import ở trên rồi thêm vào đây.
// perm: các quyền mở được trang (có 1 trong số đó là đủ), khai báo ở cuối mỗi file feature.
const ALL = [dashboard, products, inbound, layout, inventory, picking, shipping, analytics, vision, collab];
// Nhóm menu ở thanh bên trái (theo thứ tự hiện). Trang mới chưa xếp nhóm sẽ nằm ở nhóm "Khác".
const GROUPS = [
  ["Tổng quan", [dashboard, analytics]],
  ["Nhập và lưu kho", [products, inbound, vision, layout, inventory]],
  ["Xuất kho", [picking, shipping]],
  ["Phối hợp", [collab]],
];
let PAGES = [];   // các trang người đang đăng nhập được mở

// ---------- Trang chính: lưới ô chọn chức năng ----------
// Mỗi ô là 1 chức năng trong PAGES, bấm vào thì chuyển tới #/<id>
async function home() {
  return `<h1>Công việc trong kho</h1><p class="sub">Từ nhận hàng đến giao hàng, theo lô và hạn dùng</p>
    <div class="tiles">${PAGES.map((p) => `<a class="tile" href="#/${p.id}">
      ${icon(p.icon)}<b>${esc(p.name)}</b><small>${esc(p.desc)}</small></a>`).join("")}</div>`;
}

// ---------- Nút ☰ trên điện thoại: mở/đóng thanh bên ----------
// Bấm 1 mục trong menu, bấm ra ngoài thanh bên hoặc nhấn Esc thì đóng
function sideMenu() {
  const btn = document.getElementById("menuBtn"), side = document.getElementById("side");
  const set = (on) => { document.body.classList.toggle("menu", on); btn.setAttribute("aria-expanded", on); };
  btn.onclick = (e) => { e.stopPropagation(); set(!document.body.classList.contains("menu")); };
  side.addEventListener("click", (e) => { if (e.target.closest("a")) set(false); });
  document.addEventListener("click", (e) => { if (!side.contains(e.target)) set(false); });
  window.addEventListener("keydown", (e) => { if (e.key === "Escape") set(false); });
}

// ---------- Khởi động ----------
// Chưa đăng nhập -> trang đăng nhập. Đã đăng nhập -> mở các trang theo quyền.
async function start() {
  const view = document.getElementById("view");
  try {
    const { user } = await api("/me");
    if (!user) return loginPage(view);
    setMe(user);
  } catch (x) {
    view.innerHTML = `<div class="card empty"><p>Không kết nối được máy chủ: ${esc(x.message)}</p>
      <p>Kiểm tra đã chạy <b>python app.py</b> chưa</p><button class="btn" onclick="location.reload()">Thử lại</button></div>`;
    return;
  }
  PAGES = ALL.filter((p) => can(...p.perm));
  document.body.classList.add("in");     // hiện thanh bên trái (xem base.css)
  userBox(document.getElementById("userBtn"));
  sideMenu();
  startRouter(PAGES, home, GROUPS);      // bắt đầu điều hướng
  if (can("chat.use")) mountChat();      // khung chat góc phải dưới (xem chat.js)
  if (can("temp.view")) mountClimate();  // ô nhiệt độ sống ở thanh bên, 1 giây/lần (xem climate.js)
  if (can("alert.view")) mountAlerts();  // cảnh báo nổi + thanh bên, chỉ admin và lưu kho (xem alerts.js)
}
start();
