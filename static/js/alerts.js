// ===== CẢNH BÁO: mục trong thanh bên, chuông, thông báo nổi (chỉ admin, lưu kho; quyền alert.view) =====
// Hỏi /api/alerts mỗi 3 giây khi tab đang mở. Cảnh báo mức cao (high) nổi lên 8 giây rồi nằm lại trong thanh bên.
// "Sắp vượt ngưỡng" (kind soon, dự báo từ tốc độ cảm biến gửi, xem core.soon) nổi màu vàng; vượt thật thì nổi màu đỏ.
// Mỗi key (vd temp:CHL, xem core.get_alerts) chỉ nổi 1 lần trong phiên; hết lỗi quá 60 giây rồi quay lại thì nổi lại.
// Hết lỗi (vd nhiệt độ về ngưỡng) thì máy chủ không trả cảnh báo đó nữa, nên nó tự biến mất ở lần hỏi kế tiếp.
import { api, esc, icon, openDrawer } from "./core.js";

const EVERY = 3000;   // hỏi lại sau mỗi 3 giây (mức nhanh nhất kiến trúc cho phép polling)
const SHOW = 8000;    // thông báo nổi trong 8 giây
const MAX = 3;        // tối đa 3 thông báo nổi cùng lúc, phần còn lại vào thẳng thanh bên
const TOP = 4;        // thanh bên hiện 4 cảnh báo nặng nhất
const TITLE = { soon: "Sắp vượt ngưỡng", temp: "Nhiệt độ ngoài ngưỡng", expiry: "Lô đã hết hạn", stock: "Tồn kho nguy cấp", cap: "Khu kho sắp đầy" };

let list = [], busy = false;
const pops = new Map();   // key -> thông báo đang nổi
const glow = new Map();   // key -> thời điểm hết sáng của dòng trong thanh bên

const GONE = 60000;   // cảnh báo mất quá 60 giây rồi quay lại mới nổi lại (số dao động quanh ngưỡng không làm nổi liên tục)

// Các key đã nổi trong phiên này: {key: lần cuối còn thấy (ms)}, mất khi đóng tab. Dữ liệu hỏng thì coi như chưa nổi gì
function seen() {
  try {
    const v = JSON.parse(sessionStorage.getItem("shown") || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}
const keep = (s) => sessionStorage.setItem("shown", JSON.stringify(s));

// Hỏi máy chủ 1 lần; tab đang ẩn hoặc lần trước chưa xong thì bỏ qua. Mất mạng: im lặng, lần sau thử lại
async function tick() {
  if (busy || document.visibilityState !== "visible") return;
  busy = true;
  try {
    list = (await api("/alerts")).alerts;
    draw();
    popNew();
  } catch { /* máy chủ tắt hoặc mạng chập chờn */ } finally { busy = false; }
}

// Vẽ mục "Cảnh báo đang mở" trong thanh bên và số trên chuông
function draw() {
  const box = document.getElementById("sideAlerts"), n = list.length, now = Date.now();
  document.querySelector("#bell b").textContent = n || "";
  document.getElementById("bell").setAttribute("aria-label", `Cảnh báo đang mở: ${n}`);
  box.hidden = !n;
  box.innerHTML = `<div class="gh"><span>Cảnh báo đang mở</span><b>${n}</b></div>`
    + list.slice(0, TOP).map((a) => `<button type="button" class="sa ${a.level} ${a.kind}${glow.get(a.key) > now ? " new" : ""}" data-k="${esc(a.key)}">
        <i aria-hidden="true"></i><span>${esc(a.msg)}</span></button>`).join("")
    + (n > TOP ? `<button type="button" class="more">Xem tất cả ${n} cảnh báo</button>` : "");
}

// Nhãn mức độ: Sắp (dự báo, vàng), Cao (đỏ), Vừa (vàng)
const tag = (a) => a.kind === "soon" ? `<span class="tag warn">Sắp</span>`
  : `<span class="tag ${a.level === "high" ? "bad" : "warn"}">${a.level === "high" ? "Cao" : "Vừa"}</span>`;

// Ngăn bên phải liệt kê mọi cảnh báo đang mở
function openAll() {
  openDrawer("Cảnh báo đang mở", list.length ? `<ul class="list">${list.map((a) =>
    `<li class="al">${tag(a)}<span>${esc(a.msg)}</span></li>`).join("")}</ul>`
    : `<p class="empty">Không có cảnh báo</p>`);
}

// Cảnh báo mức cao chưa nổi lần nào thì cho nổi; key đã hết lỗi quá GONE thì xóa khỏi danh sách đã nổi
function popNew() {
  const shown = seen(), live = new Set(list.map((a) => a.key)), t = Date.now();
  for (const k of Object.keys(shown)) {
    if (live.has(k)) shown[k] = t;
    else if (t - shown[k] > GONE) delete shown[k];   // hết lỗi đủ lâu: lần sau quay lại thì nổi lại
  }
  for (const [k] of pops) if (!live.has(k)) drop(k, false);   // đang nổi mà lỗi đã hết thì gỡ luôn
  for (const a of list) {
    if (a.level !== "high" || a.key in shown) continue;
    shown[a.key] = t;
    if (pops.size < MAX) pop(a);
  }
  keep(shown);
}

// Hiện 1 thông báo nổi có thanh đếm lùi; hết 8 giây hoặc bấm × thì trượt sang trái vào thanh bên
function pop(a) {
  const el = document.createElement("div");
  el.className = "pop" + (a.kind === "soon" ? " warn" : "");   // dự báo: vàng, đã vượt: đỏ
  el.setAttribute("role", "alert");
  el.innerHTML = `<span class="sign" aria-hidden="true">!</span>
    <div class="tx"><b>${esc(TITLE[a.kind] || "Cảnh báo")}</b><span>${esc(a.msg)}</span><i class="bar" aria-hidden="true"></i></div>
    <button type="button" class="iconbtn" aria-label="Đóng">${icon("close")}</button>`;
  el.querySelector("button").onclick = () => drop(a.key);
  el.tm = setTimeout(() => drop(a.key), SHOW);
  pops.set(a.key, el);
  document.getElementById("pops").append(el);
}

// Gỡ thông báo nổi; light = làm sáng dòng tương ứng trong thanh bên 1,5 giây cho người dùng thấy nó đã nằm ở đó
function drop(k, light = true) {
  const el = pops.get(k);
  if (!el) return;
  pops.delete(k);
  clearTimeout(el.tm);
  el.classList.add("out");
  setTimeout(() => el.remove(), 300);
  if (!light) return;
  glow.set(k, Date.now() + 1500);
  const it = document.querySelector(`#sideAlerts [data-k="${CSS.escape(k)}"]`);
  it?.classList.add("new");
  setTimeout(() => document.querySelector(`#sideAlerts [data-k="${CSS.escape(k)}"]`)?.classList.remove("new"), 1500);
}

// Gọi 1 lần sau khi đăng nhập, chỉ khi người dùng có quyền alert.view (xem app.js)
export function mountAlerts() {
  const bell = document.getElementById("bell");
  bell.hidden = false;
  bell.onclick = openAll;
  document.getElementById("sideAlerts").onclick = (e) => { if (e.target.closest("button")) openAll(); };
  document.addEventListener("visibilitychange", tick);   // quay lại tab thì hỏi ngay
  tick();
  setInterval(tick, EVERY);
}
