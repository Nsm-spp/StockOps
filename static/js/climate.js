// ===== NHIỆT ĐỘ SỐNG: ô "Nhiệt độ kho" ở thanh bên, hỏi /api/climate mỗi 1 giây (ADR-024) =====
// Màu từng khu do máy chủ tính (level: ok / soon / bad / lost, xem core.climate) để luật chỉ nằm 1 chỗ.
// Cảm biến (temp_sim) im quá 10 giây thì máy chủ đưa khu về nhiệt độ ổn định giữa ngưỡng, ô hiện "mất tín hiệu".
// Mỗi lần có số mới thì phát sự kiện "climate" để trang đang mở (vd Sơ đồ kho) cập nhật số tại chỗ.
import { api, esc, num } from "./core.js";

const EVERY = 1000;   // hỏi lại sau mỗi 1 giây
const HEAD = { live: "Trực tiếp", lost: "Mất tín hiệu", none: "Chưa có cảm biến" };
let busy = false;

// Mũi tên xu hướng theo tốc độ °C/phút (dưới 0,02 coi như đứng yên)
const arrow = (r) => (r == null ? "" : r >= 0.02 ? "↑" : r <= -0.02 ? "↓" : "→");

// Vẽ khung 1 lần, các lần sau chỉ đổi chữ và màu tại chỗ để số chạy mượt, không nháy
function draw(zs) {
  const box = document.getElementById("sideClimate");
  if (!box.dataset.ready) {
    box.innerHTML = `<div class="gh"><span>Nhiệt độ kho</span><small class="st"></small></div>`
      + zs.map((z) => `<div class="cl" data-c="${esc(z.code)}" title="${esc(z.name)}: ngưỡng ${num(z.tmin)}..${num(z.tmax)}°C">
          <b>${esc(z.code)}</b><span class="t"></span><i aria-hidden="true"></i></div>`).join("");
    box.dataset.ready = "1";
    box.hidden = false;
  }
  const st = zs.some((z) => z.state === "live") ? "live" : zs.some((z) => z.state === "lost") ? "lost" : "none";
  const head = box.querySelector(".st");
  head.textContent = HEAD[st];
  head.className = "st " + st;
  for (const z of zs) {
    const row = box.querySelector(`[data-c="${CSS.escape(z.code)}"]`);
    if (!row) continue;
    row.className = "cl " + z.level;
    row.querySelector(".t").textContent = `${num(z.temp)}°C`;
    row.querySelector("i").textContent = z.state === "lost" ? "mất" : arrow(z.rate);
  }
}

// Hỏi máy chủ 1 lần; tab ẩn hoặc lần trước chưa xong thì bỏ qua; mất mạng thì im lặng, lần sau thử lại
async function tick() {
  if (busy || document.visibilityState !== "visible") return;
  busy = true;
  try {
    const { zones } = await api("/climate");
    draw(zones);
    window.dispatchEvent(new CustomEvent("climate", { detail: zones }));
  } catch { /* máy chủ tắt hoặc mạng chập chờn */ } finally { busy = false; }
}

// Gọi 1 lần sau khi đăng nhập (mọi role đều có temp.view, xem app.js)
export function mountClimate() {
  document.addEventListener("visibilitychange", tick);   // quay lại tab thì hỏi ngay
  tick();
  setInterval(tick, EVERY);
}
