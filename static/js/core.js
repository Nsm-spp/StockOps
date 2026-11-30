// ===== CORE: công cụ dùng chung cho mọi feature =====
// Gồm: gọi API, thông báo, hộp thoại, form, các mảnh giao diện dùng lại, và bộ điều hướng.
// Mỗi file trong js/features/ sẽ import những thứ cần từ đây.

// ---------- Hằng số dùng chung ----------
// STORE: tên hiển thị của loại kho. SO: trạng thái đơn bán -> [chữ hiển thị, màu tag]
export const STORE = { dry: "Kho khô", chilled: "Kho mát", frozen: "Kho đông", cosmetics: "Mỹ phẩm" };
export const SO = { new: ["Mới", "warn"], picked: ["Đã soạn", "info"], shipping: ["Đang giao", "info"], delivered: ["Đã giao", "ok"], cancelled: ["Đã hủy", "bad"] };

// ---------- Hàm định dạng ----------
// num: số có dấu phân cách hàng nghìn kiểu Việt Nam (1.234.567)
export const num = (n) => Number(n || 0).toLocaleString("vi-VN");
// vnd: tiền rút gọn theo tỷ / triệu / đồng
export const vnd = (n) => (n >= 1e9 ? num((n / 1e9).toFixed(2)) + " tỷ" : n >= 1e6 ? num((n / 1e6).toFixed(1)) + " triệu" : num(n) + " đ");
// dmy: đổi ngày "YYYY-MM-DD" sang "DD/MM/YYYY"
export const dmy = (s) => s.slice(8, 10) + "/" + s.slice(5, 7) + "/" + s.slice(0, 4);
// dmyt: đổi "YYYY-MM-DDTHH:MM:SS" sang "DD/MM/YYYY HH:MM"
export const dmyt = (s) => dmy(s) + " " + s.slice(11, 16);
// today: trả ngày hiện tại theo định dạng "YYYY-MM-DD" (dùng làm giá trị mặc định cho ô ngày)
export const today = () => new Date().toLocaleDateString("sv-SE");
// ngayThangNam: tách chuỗi YYYY-MM-DD thành "Ngày dd tháng mm năm yyyy" cho biểu mẫu chứng từ
export function ngayThangNam(iso) {
  const [y, m, d] = String(iso || today()).slice(0, 10).split("-");
  return `Ngày ${d} tháng ${m} năm ${y}`;
}
// tienBangChu: đọc số tiền VNĐ thành chữ tiếng Việt chuẩn kế toán cho các mẫu phiếu kho
export function tienBangChu(amount) {
  const n = Math.round(Math.max(0, Number(amount) || 0));
  if (n === 0) return "Không đồng.";
  const DIG = ["không", "một", "hai", "ba", "bốn", "năm", "sáu", "bảy", "tám", "chín"];
  const UNIT = ["", "nghìn", "triệu", "tỷ", "nghìn tỷ"];
  const read3 = (v, full) => {
    const tr = Math.floor(v / 100), ch = Math.floor((v % 100) / 10), dv = v % 10;
    const p = [];
    if (full || tr > 0) p.push(DIG[tr] + " trăm");
    if (ch > 1) {
      p.push(DIG[ch] + " mươi");
      if (dv === 1) p.push("mốt");
      else if (dv === 5) p.push("lăm");
      else if (dv > 0) p.push(DIG[dv]);
    } else if (ch === 1) {
      p.push("mười");
      if (dv === 5) p.push("lăm");
      else if (dv > 0) p.push(DIG[dv]);
    } else if (dv > 0) {
      if (full || tr > 0) p.push("linh");
      p.push(DIG[dv]);
    }
    return p.join(" ");
  };
  const groups = [];
  let rem = n;
  while (rem > 0) { groups.push(rem % 1000); rem = Math.floor(rem / 1000); }
  const words = [];
  for (let i = groups.length - 1; i >= 0; i--) {
    if (groups[i] === 0) continue;
    const seg = read3(groups[i], i < groups.length - 1);
    words.push(UNIT[i] ? `${seg} ${UNIT[i]}` : seg);
  }
  const s = words.join(" ") + (n % 1000 === 0 ? " đồng chẵn." : " đồng.");
  return s.charAt(0).toUpperCase() + s.slice(1);
}
// esc: chống chèn mã độc khi hiển thị chữ do người dùng nhập
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------- Người đang đăng nhập ----------
// me: { username, name, role, role_name, perms } hoặc null. Ẩn nút chỉ để gọn mắt; chặn thật nằm ở backend.
export let me = null;
export const setMe = (u) => { me = u; };
// can: người đang đăng nhập có ít nhất 1 trong các quyền này không
export const can = (...ps) => !!me && ps.some((p) => me.perms.includes(p));

// ---------- Gọi API của Python ----------
// Gửi request tới /api + path; hỗ trợ cả JSON và FormData (upload file Excel/CSV)
export async function api(path, method = "GET", body) {
  const isForm = body instanceof FormData;
  const r = await fetch("/api" + path, {
    method,
    headers: body && !isForm ? { "Content-Type": "application/json" } : {},
    body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
  });
  // Hết phiên giữa chừng: tải lại trang để về màn hình đăng nhập
  if (r.status === 401 && me) { location.reload(); return new Promise(() => {}); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || "Lỗi " + r.status);   // ném đúng lời giải thích của server
  return d;
}

// ---------- Icon ----------
// iconSrc: đường dẫn file icon trong /icons/. icon: thẻ icon, màu theo chữ xung quanh (xem .ic trong base.css)
export const iconSrc = (key) => `/icons/${key}.svg`;
export const icon = (key) => `<span class="ic" style="--i:url(${iconSrc(key)})" aria-hidden="true"></span>`;

// ---------- Thông báo nhỏ (toast), tự ẩn sau 3 giây ----------
let tm;
// Hiện thông báo ở cuối màn hình; ok = false thì hiện màu đỏ (lỗi)
export function toast(msg, ok = true) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.className = "toast show" + (ok ? "" : " err");
  clearTimeout(tm);
  tm = setTimeout(() => (t.className = "toast"), 3000);
}

// ---------- Hộp thoại (modal) ----------
// Mở hộp thoại với nội dung HTML cho trước
export function openModal(html) {
  const m = document.getElementById("modal");
  m.innerHTML = `<div class="box">${html}</div>`;
  m.classList.add("show");
}
// Đóng hộp thoại; bấm ra vùng tối bên ngoài hộp cũng đóng
export function closeModal() { document.getElementById("modal").classList.remove("show"); }
window.addEventListener("click", (e) => { if (e.target.id === "modal") closeModal(); });

// ---------- Ngăn chi tiết bên phải (drawer) ----------
let back;   // phần tử đang được chọn trước khi mở ngăn, để trả con trỏ về khi đóng
// Mở ngăn với tiêu đề (chữ thường) và nội dung HTML
export function openDrawer(title, html) {
  const d = document.getElementById("drawer");
  if (d.hidden) back = document.activeElement;
  d.innerHTML = `<header><h2>${esc(title)}</h2><button class="iconbtn" aria-label="Đóng" onclick="closeDrawer()">${icon("close")}</button></header><div class="body">${html}</div>`;
  d.hidden = false;
  d.querySelector("button").focus({ preventScroll: true });
}
// Đóng ngăn; bấm phím Esc cũng đóng
export function closeDrawer() {
  const d = document.getElementById("drawer");
  if (d.hidden) return;
  d.hidden = true;
  if (back?.isConnected) back.focus({ preventScroll: true });
}
window.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDrawer(); });

// Tạo form trong hộp thoại. fields: [{k, label, type, val, opts:[[giá trị,chữ]], opt:bỏ-bắt-buộc}]
// Bấm lưu -> gọi onOk(dữ liệu form); thành công thì đóng hộp, báo "Đã lưu" và vẽ lại trang
export function form(title, fields, onOk, okText = "Lưu") {
  const inputs = fields.map((f) => `<label>${f.label}${f.opts
    ? `<select name="${f.k}">${f.opts.map((o) => `<option value="${esc(o[0])}">${esc(o[1])}</option>`).join("")}</select>`
    : `<input name="${f.k}" type="${f.type || "text"}" value="${esc(f.val ?? "")}" ${f.opt ? "" : "required"}>`}</label>`).join("");
  openModal(`<h2>${title}</h2><form id="f">${inputs}
    <div class="acts"><button type="button" class="btn ghost" onclick="closeModal()">Hủy</button><button class="btn">${okText}</button></div></form>`);
  document.getElementById("f").onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector("button:not([type=button])");
    if (btn.disabled) return;   // đang gửi: bỏ qua lần bấm / Enter thứ hai
    btn.disabled = true;
    try {
      await onOk(Object.fromEntries(new FormData(e.target)));
      closeModal(); toast("Đã lưu"); route();
    } catch (x) { toast(x.message, false); } finally { btn.disabled = false; }
  };
}

// Hộp xác nhận trước thao tác quan trọng
export function confirmBox(text, fn) {
  openModal(`<h2>Xác nhận</h2><p>${text}</p><div class="acts">
    <button class="btn ghost" onclick="closeModal()">Hủy</button><button class="btn red" id="yes">Đồng ý</button></div>`);
  document.getElementById("yes").onclick = () => { closeModal(); run(fn, "Đã thực hiện"); };
}

// Chạy 1 thao tác rồi vẽ lại trang; lỗi thì hiện thông báo đỏ.
// Đang chờ thao tác trước thì bỏ qua (chống bấm đúp). Chặn thật nằm ở backend (lock() trong wms/db.py).
let busy = false;
export async function run(fn, msg) {
  if (busy) return;
  busy = true;
  try { await fn(); toast(msg); route(); } catch (x) { toast(x.message, false); } finally { busy = false; }
}

// ---------- Mảnh giao diện dùng lại ----------
// table: bảng có tiêu đề; tên cột kết thúc bằng "*" thì canh phải. Không có dòng nào -> "Chưa có dữ liệu"
export const table = (heads, body) => body
  ? `<div class="scroll"><table><thead><tr>${heads.map((h) => `<th class="${h.endsWith("*") ? "r" : ""}">${h.replace("*", "")}</th>`).join("")}</tr></thead><tbody>${body}</tbody></table></div>`
  : `<div class="empty">Chưa có dữ liệu</div>`;
// kpi: ô chỉ số gồm nhãn, giá trị lớn và dòng giải thích
export const kpi = (lb, val, ht) => `<div class="kpi"><div class="lb">${lb}</div><div class="val">${val}</div><div class="ht">${ht}</div></div>`;
// hbar: thanh ngang dài theo phần trăm (tối đa 100%), kèm tên và chữ hiển thị
export const hbar = (name, pct, txt, cls = "") => `<div class="hb"><div class="t"><span>${esc(name)}</span><b>${txt}</b></div>
  <div class="track"><div class="fill ${cls}" style="width:${Math.min(pct, 100)}%"></div></div></div>`;
// seg: nhóm nút chọn 1 trong nhiều. opts: [[giá trị, chữ]], fn: tên hàm gọi khi bấm, nhận giá trị
export const seg = (label, opts, val, fn) => `<div class="seg" role="group" aria-label="${label}">${opts.map(([v, t]) =>
  `<button type="button" aria-pressed="${v === val}" data-v="${v}" onclick="${fn}('${v}')">${t}</button>`).join("")}</div>`;
// segSet: đánh dấu lại nút đang chọn trong nhóm seg nằm trong phần tử el
export const segSet = (el, val) => el.querySelectorAll(".seg button").forEach((b) => b.setAttribute("aria-pressed", b.dataset.v === String(val)));
// capCls: màu thanh sức chứa (>= 90% đỏ, >= 80% vàng)
export const capCls = (p) => (p >= 90 ? "bad" : p >= 80 ? "warn" : "");
// expTag: nhãn hạn dùng Hết hạn / Cận date / Còn hạn
export const expTag = (exp, today, near) => exp < today ? `<span class="tag bad">Hết hạn</span>`
  : exp <= near ? `<span class="tag warn">Cận date</span>` : `<span class="tag ok">Còn hạn</span>`;
// loc: nhãn kệ ghi mã vị trí, vd FRZ-02 (bỏ bin thì chỉ ghi mã khu)
export const loc = (zone, bin) => `<span class="loc">${esc(zone)}${bin ? "-" + String(bin).padStart(2, "0") : ""}</span>`;
// slot: số ô -> dãy, ô, tầng (đếm từ 1) theo kích thước kệ của khu z {bays, levels}
//   bin − 1 = ((dãy−1)·bays + (ô−1))·levels + (tầng−1)
export const slot = (bin, z) => {
  const i = bin - 1;
  return { rack: Math.floor(i / (z.bays * z.levels)) + 1, bay: (Math.floor(i / z.levels) % z.bays) + 1, level: (i % z.levels) + 1 };
};
// spot: chữ ghi vị trí ô, vd "dãy B · ô 3 · tầng 2" (dãy ghi bằng chữ A, B, C…)
export const spot = (bin, z) => {
  const s = slot(bin, z);
  return `dãy ${String.fromCharCode(64 + s.rack)} · ô ${s.bay} · tầng ${s.level}`;
};
// STAT: trạng thái tồn của SKU -> [chữ hiển thị, màu tag] (luật tính nằm ở core.py)
export const STAT = { ok: ["Ổn định", "ok"], low: ["Thấp", "warn"], crit: ["Nguy cấp", "bad"] };
// plain: bỏ dấu tiếng Việt và viết thường, để tìm kiếm không cần gõ dấu
export const plain = (s) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[đĐ]/g, "d").toLowerCase();
// soTag: nhãn trạng thái đơn bán
export const soTag = (s) => `<span class="tag ${SO[s][1]}">${SO[s][0]}</span>`;
// pickList: danh sách các lô đã được chọn (FEFO) cho 1 đơn
export const pickList = (o) => o.picks.map((k) =>
  `<small>Lô ${esc(k.batch_no)} · HSD ${dmy(k.exp)} · ${loc(k.zone, k.bin)} · ${num(k.qty)} thùng</small>`).join("");

// ---------- Điều hướng (router) ----------
// Đọc phần sau dấu # trên địa chỉ (vd #/sku) rồi vẽ trang tương ứng vào <main>.
// page = { id, name, desc, icon, render, after?, leave?, wide? }
//   render(): trả HTML. after(view): chạy sau khi HTML đã lên trang. leave(): dọn dẹp trước khi vẽ trang khác.
let PAGES = [], GROUPS = [], home, cur, seq = 0;
// Khởi động router: lưu danh sách trang và nhóm menu, vẽ lại mỗi khi địa chỉ # thay đổi.
// groups: [[tên nhóm, [page, ...]], ...]; trang không nằm trong nhóm nào thì vào nhóm "Khác".
export function startRouter(pages, homeFn, groups = []) {
  PAGES = pages; home = homeFn; GROUPS = groups;
  window.onhashchange = () => { document.getElementById("view").innerHTML = ""; window.scrollTo(0, 0); route(); };
  route();
}

// params: phần sau dấu ? trên địa chỉ, vd #/map?q=SKU-004 -> params().get("q")
export const params = () => new URLSearchParams(location.hash.split("?")[1] || "");

// Vẽ menu dọc theo nhóm vào thanh bên; mục đang mở được đánh dấu
function drawNav(id, page) {
  const link = (href, on, ic, name) => `<a href="${href}" ${on ? `class="on" aria-current="page"` : ""}>${icon(ic)}<span>${esc(name)}</span></a>`;
  const item = (p) => link("#/" + p.id, p.id === id, p.icon, p.name);
  const block = (name, ps) => (ps.length ? `<div class="gh">${esc(name)}</div>` + ps.map(item).join("") : "");
  const used = new Set(GROUPS.flatMap(([, ps]) => ps));
  document.getElementById("nav").innerHTML = link("#/", !page, "logo", "Trang chính")
    + GROUPS.map(([name, ps]) => block(name, ps.filter((p) => PAGES.includes(p)))).join("")
    + block("Khác", PAGES.filter((p) => !used.has(p)));
  document.getElementById("ttl").textContent = page ? page.name : "Trang chính";
}

// Vẽ trang ứng với địa chỉ hiện tại: menu + nội dung; lỗi tải dữ liệu thì hiện nút "Thử lại"
export async function route() {
  const my = ++seq;   // đánh số lượt vẽ, để lượt cũ tải xong muộn không đè lên trang mới
  const id = location.hash.slice(2).split("?")[0] || "home";
  const page = PAGES.find((p) => p.id === id);
  const view = document.getElementById("view");
  drawNav(id, page);
  if (!view.innerHTML) view.innerHTML = `<div class="skel"></div><div class="skel"></div>`;
  let html, err;
  try {
    html = page ? await page.render() : await home();
  } catch (x) {
    err = true;
    html = `<div class="card empty"><p>Không tải được dữ liệu: ${esc(x.message)}</p>
      <p>Kiểm tra đã chạy <b>python app.py</b> chưa</p><button class="btn" onclick="route()">Thử lại</button></div>`;
  }
  if (my !== seq) return;
  if (cur?.leave) cur.leave();
  cur = err ? null : page;
  closeDrawer();
  document.body.classList.toggle("wide", !!cur?.wide);
  view.innerHTML = html;
  if (cur?.after) cur.after(view);
}

// Cho phép onclick="..." trong HTML gọi được các hàm này
Object.assign(window, { route, closeModal, closeDrawer, run, api });

// ---------- Biểu mẫu dùng chung: Mẫu số 04 - TH (PHIẾU TRẢ HÀNG 2 chiều: Khách trả / Xuất trả NCC) ----------
export function printPthSlip(v) {
  if (!v) return;
  const isSup = v.return_type === "supplier_out";
  const dateIso = String(v.created_at || today()).slice(0, 10);
  const dept = isSup ? "Kho vận & Tiếp nhận Hàng hóa" : "Kinh doanh & Dịch vụ Khách hàng (Sales & CS)";
  const acctNo = isSup ? "Nợ: 331<br>Có: 1561" : "Nợ: 1561<br>Có: 632";
  const whLoc = v.warehouse_loc || (isSup ? "Kho Tổng StockOps (Cửa xuất trả Nhà cung cấp)" : "Kho Tổng StockOps (Khu vực tiếp nhận & kiểm định hàng hoàn)");
  const items = v.items || [];
  const totAmt = v.total_amount ?? items.reduce((s, it) => s + (Number(it.actual_qty) || 0) * (Number(it.unit_price) || 0), 0);
  const words = tienBangChu(totAmt).replace(/\.$/, "./.");
  const att = v.attached_docs || (isSup
    ? `01 Biên bản từ chối / đối chiếu hàng trả NCC & Phiếu kiểm đếm thực tế`
    : `01 Biên bản nhận lại hàng bán bị trả lại số BBHT-${dateIso.replace(/-/g, "")} & Phiếu kiểm tra QC tái nhập kho`);

  const trs = items.map((it, i) => {
    const uCap = (it.unit || "Thùng").charAt(0).toUpperCase() + (it.unit || "thùng").slice(1);
    const lineAmt = (Number(it.actual_qty) || 0) * (Number(it.unit_price) || 0);
    return `<tr>
      <td class="c">${i + 1}</td>
      <td>${esc(it.product_name)}</td>
      <td class="c">${esc(it.sku)}</td>
      <td class="c">${esc(uCap)}</td>
      <td class="c">${num(it.doc_qty)}</td>
      <td class="c">${num(it.actual_qty)}</td>
      <td class="r">${num(it.unit_price)}</td>
      <td class="r">${num(lineAmt)}</td>
    </tr>`;
  }).join("");

  const w = window.open("", "_blank", "width=940,height=820");
  if (!w) return toast("Trình duyệt đang chặn cửa sổ in — hãy cho phép popup", false);
  w.document.write(`<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8"><title>Phiếu trả hàng ${esc(v.pth_no)}</title>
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
    .sigs{display:grid;grid-template-columns:repeat(5,1fr);gap:12px;margin-top:22px;text-align:center}
    .sig-space{height:72px}
    @media print{.noprint{display:none}}</style></head><body>
    <div style="text-align:right;margin-bottom:8px" class="noprint">
      <button onclick="window.print()" style="padding:6px 14px;cursor:pointer;font-family:sans-serif">In / Lưu PDF Phiếu Trả Hàng (Mẫu 04 - TH)</button>
    </div>
    <div class="hdr">
      <div><b>Đơn vị:</b> Hệ thống Kho Thông Minh StockOps<br><b>Bộ phận:</b> ${esc(dept)}</div>
      <div class="hdr-r"><b>Mẫu số: 04 - TH</b><br><i>(Chứng từ theo dõi hàng trả lại<br>nhà cung cấp / khách hàng trả lại)</i></div>
    </div>
    <div class="ttl">
      <h1>PHIẾU TRẢ HÀNG</h1>
      <div><i>${esc(ngayThangNam(dateIso))}</i></div>
      <div><b>Số: ${esc(v.pth_no)}</b></div>
      <div class="acct">${acctNo}</div>
    </div>
    <div class="meta">
      <p>- Loại giao dịch: &nbsp; ${isSup ? "☑" : "☐"} Xuất trả lại Nhà cung cấp (NCC) &nbsp;&nbsp;&nbsp;&nbsp;&nbsp; ${!isSup ? "☑" : "☐"} Nhập lại hàng Khách hàng trả</p>
      <p>- Tên đối tác (NCC / Khách hàng): ${esc(v.partner_name)}</p>
      <p>- Người giao / Người nhận hàng: ${esc(v.contact_person || "Đại diện giao nhận")} - SĐT / Bộ phận: ${esc(v.contact_phone || "Bộ phận tiếp nhận hàng hóa")}</p>
      <p>- Theo Hóa đơn / Phiếu gốc số: ${esc(v.orig_doc_no || "Chứng từ giao nhận đối chiếu tại kho")}</p>
      <p>- Kho thực hiện (xuất / nhập): ${esc(whLoc)}<br>&nbsp; Địa điểm: KCN Sóng Thần 1, Bình Dương</p>
      <p>- Lý do trả hàng: ${esc(v.reason)}</p>
    </div>
    <table>
      <thead>
        <tr>
          <th rowspan="2" style="width:40px">STT</th>
          <th rowspan="2">Tên, nhãn hiệu, quy cách, phẩm chất<br>vật tư, dụng cụ, sản phẩm, hàng hóa</th>
          <th rowspan="2" style="width:86px">Mã số</th>
          <th rowspan="2" style="width:65px">Đơn vị<br>tính</th>
          <th colspan="2">Số lượng</th>
          <th rowspan="2" style="width:95px">Đơn giá<br>(VNĐ)</th>
          <th rowspan="2" style="width:115px">Thành tiền<br>(VNĐ)</th>
        </tr>
        <tr><th style="width:76px">Theo<br>chứng từ</th><th style="width:78px">Thực trả /<br>nhận</th></tr>
        <tr><th>A</th><th>B</th><th>C</th><th>D</th><th>1</th><th>2</th><th>3</th><th>4</th></tr>
      </thead>
      <tbody>
        ${trs}
        <tr>
          <td></td><td class="c"><b>Cộng</b></td><td class="c"><b>x</b></td><td class="c"><b>x</b></td>
          <td class="c"><b>x</b></td><td class="c"><b>x</b></td>
          <td class="c"><b>x</b></td><td class="r"><b>${num(totAmt)}</b></td>
        </tr>
      </tbody>
    </table>
    <div class="meta">
      <p>- Tổng số tiền hàng trả (viết bằng chữ): <b><i>${esc(words)}</i></b></p>
      <p>- Chứng từ gốc / Biên bản xác nhận kèm theo: ${esc(att)}</p>
    </div>
    <div style="text-align:right;margin-top:8px"><i>${esc(ngayThangNam(dateIso))}</i></div>
    <div class="sigs">
      <div><b>Người lập phiếu</b><br><i>(Ký, họ tên)</i><div class="sig-space"></div><b>${esc(v.created_name || me?.name || "")}</b></div>
      <div><b>Đại diện NCC /<br>Khách hàng</b><br><i>(Ký, họ tên)</i><div class="sig-space"></div><b>${esc(v.contact_person || "")}</b></div>
      <div><b>Thủ kho</b><br><i>(Ký, họ tên)</i><div class="sig-space"></div><b>Trần Quốc Bảo</b></div>
      <div><b>Kế toán trưởng</b><br><i>(Ký, họ tên)</i><div class="sig-space"></div><b>Lê Thị Minh Châu</b></div>
      <div><b>Giám đốc</b><br><i>(Ký, họ tên)</i><div class="sig-space"></div><b>Võ Hoàng Nam</b></div>
    </div></body></html>`);
  w.document.close();
}

export function openPthModal(v) {
  if (!v) return;
  const isSup = v.return_type === "supplier_out";
  const dateIso = String(v.created_at || today()).slice(0, 10);
  const dept = isSup ? "Kho vận & Tiếp nhận Hàng hóa" : "Kinh doanh & Dịch vụ Khách hàng (Sales & CS)";
  const acctTxt = isSup ? "Nợ: 331 / Có: 1561" : "Nợ: 1561 / Có: 632";
  const whLoc = v.warehouse_loc || (isSup ? "Kho Tổng StockOps (Cửa xuất trả Nhà cung cấp)" : "Kho Tổng StockOps (Khu vực tiếp nhận & kiểm định hàng hoàn)");
  const items = v.items || [];
  const totAmt = v.total_amount ?? items.reduce((s, it) => s + (Number(it.actual_qty) || 0) * (Number(it.unit_price) || 0), 0);
  const words = tienBangChu(totAmt).replace(/\.$/, "./.");
  const att = v.attached_docs || (isSup
    ? "01 Biên bản từ chối / đối chiếu hàng trả NCC & Phiếu kiểm đếm thực tế"
    : `01 Biên bản nhận lại hàng bán bị trả lại số BBHT-${dateIso.replace(/-/g, "")} & Phiếu kiểm tra QC tái nhập kho`);

  const trs = items.map((it, i) => {
    const uCap = (it.unit || "Thùng").charAt(0).toUpperCase() + (it.unit || "thùng").slice(1);
    const lineAmt = (Number(it.actual_qty) || 0) * (Number(it.unit_price) || 0);
    return `<tr>
      <td class="c">${i + 1}</td>
      <td><b>${esc(it.product_name)}</b>${it.batch_no ? `<br><small style="color:var(--muted)">Lô: ${esc(it.batch_no)}${it.exp ? ` · HSD ${dmy(it.exp)}` : ""}</small>` : ""}</td>
      <td class="c">${esc(it.sku)}</td>
      <td class="c">${esc(uCap)}</td>
      <td class="c">${num(it.doc_qty)}</td>
      <td class="c"><b>${num(it.actual_qty)}</b></td>
      <td class="r">${num(it.unit_price)}</td>
      <td class="r"><b>${num(lineAmt)}</b></td>
    </tr>`;
  }).join("");

  openModal(`<div class="head card-head" style="margin-bottom:6px">
      <h2>Phiếu Trả Hàng ${esc(v.pth_no)} <span class="tag ${isSup ? "warn" : "info"}">${isSup ? "Xuất trả lại NCC" : "Nhập lại hàng Khách trả"}</span></h2>
      <button type="button" class="btn sm" id="btnPrintPthTop">${icon("download")} In / Xuất PDF Mẫu 04 - TH</button>
    </div>
    <section class="pnk" aria-label="Mẫu số 04 - TH Phiếu Trả Hàng">
      <div class="pnk-top">
        <div><b>Đơn vị:</b> Hệ thống Kho Thông Minh StockOps<br><b>Bộ phận:</b> ${esc(dept)}</div>
        <div class="r"><b>Mẫu số: 04 - TH</b><br><i>(Chứng từ theo dõi hàng trả lại<br>nhà cung cấp / khách hàng trả lại)</i></div>
      </div>
      <div class="pnk-title">
        <h3>PHIẾU TRẢ HÀNG</h3>
        <small><i>${esc(ngayThangNam(dateIso))}</i> — Số: <b>${esc(v.pth_no)}</b> · ${acctTxt}</small>
      </div>
      <div class="pnk-meta">
        <div>- <b>Loại giao dịch:</b> &nbsp; ${isSup ? "☑" : "☐"} Xuất trả lại Nhà cung cấp (NCC) &nbsp;&nbsp;&nbsp;&nbsp; ${!isSup ? "☑" : "☐"} Nhập lại hàng Khách hàng trả</div>
        <div>- <b>Tên đối tác (NCC / Khách hàng):</b> ${esc(v.partner_name)}</div>
        <div>- <b>Người giao / Người nhận hàng:</b> ${esc(v.contact_person || "Đại diện giao nhận")} — <b>SĐT / Bộ phận:</b> ${esc(v.contact_phone || "Bộ phận tiếp nhận hàng hóa")}</div>
        <div>- <b>Theo Hóa đơn / Phiếu gốc số:</b> ${esc(v.orig_doc_no || "Chứng từ giao nhận đối chiếu tại kho")}</div>
        <div>- <b>Kho thực hiện (xuất / nhập):</b> ${esc(whLoc)} — <b>Địa điểm:</b> KCN Sóng Thần 1, Bình Dương</div>
        <div>- <b>Lý do trả hàng:</b> ${esc(v.reason)}</div>
      </div>
      <div class="scroll">
        <table class="pnk-tbl">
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
            <tr><th style="width:76px">Theo chứng từ</th><th style="width:78px">Thực trả / nhận</th></tr>
            <tr class="sub-hd"><th>A</th><th>B</th><th>C</th><th>D</th><th>1</th><th>2</th><th>3</th><th>4</th></tr>
          </thead>
          <tbody>
            ${trs}
            <tr>
              <td></td><td class="c"><b>Cộng</b></td><td class="c"><b>x</b></td><td class="c"><b>x</b></td>
              <td class="c"><b>x</b></td><td class="c"><b>x</b></td>
              <td class="c"><b>x</b></td><td class="r"><b>${num(totAmt)}</b></td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="pnk-foot">
        <div>- <b>Tổng số tiền hàng trả (viết bằng chữ):</b> <i>${esc(words)}</i></div>
        <div>- <b>Chứng từ gốc / Biên bản xác nhận kèm theo:</b> ${esc(att)}</div>
      </div>
      <div class="pnk-sigs" style="grid-template-columns:repeat(5,1fr)">
        <div><b>Người lập phiếu</b><small>(Ký, họ tên)</small><b>${esc(v.created_name || me?.name || "")}</b></div>
        <div><b>Đại diện NCC / Khách</b><small>(Ký, họ tên)</small><b>${esc(v.contact_person || "Ký xác nhận")}</b></div>
        <div><b>Thủ kho</b><small>(Ký, họ tên)</small><b>Trần Quốc Bảo</b></div>
        <div><b>Kế toán trưởng</b><small>(Ký, họ tên)</small><b>Lê Thị Minh Châu</b></div>
        <div><b>Giám đốc</b><small>(Ký, họ tên)</small><b>Võ Hoàng Nam</b></div>
      </div>
    </section>
    <div class="acts">
      <button type="button" class="btn ghost" onclick="closeModal()">Đóng</button>
      <button type="button" class="btn" id="btnPrintPthBot">In Phiếu Trả Hàng (Mẫu 04 - TH)</button>
    </div>`);
  document.querySelector("#modal .box").classList.add("xwide");
  document.getElementById("btnPrintPthTop").onclick = () => printPthSlip(v);
  document.getElementById("btnPrintPthBot").onclick = () => printPthSlip(v);
}
