// Feature: Sơ đồ kho 2D / 3D — Trợ lý Tìm kiếm, Lọc trực quan, Định vị bay camera 3D & Hồ sơ chi tiết hàng hóa.
import { api, can, loc, hbar, capCls, expTag, seg, segSet, params, plain, toast, num, vnd, esc, dmy, slot, spot, table } from "../core.js";
import { openScanModal } from "./vision.js";

let d = null;          // dữ liệu /api/layout
let bins = {};         // key (vd DRY3) -> thông tin ô có hàng, kèm khu
let fl = {};           // luồng hàng đã xếp cửa, đưa vào 3D (xem flows())
let mode = "3d";       // 2d | 3d
let color = "exp";     // exp: hạn dùng | abc: hạng ABC | status: trạng thái QC/giữ đơn | fill: mức đầy
let qf = "all";        // all | near | expired | reserved | qc_lock | abc_a | fragile
let catFilter = "";    // lọc theo ngành hàng
let dirTab = "sku";    // sku: gom theo mã sản phẩm | bin: liệt kê từng ô kệ
let showLabels3d = false;
let zone = "", q = "", sel = null;   // khu đang xem, từ khóa tìm, ô đang chọn
let view3d = null, turn = 0;         // cảnh 3D đang mở; số lượt vẽ để bỏ lượt tải 3D cũ
try { mode = localStorage.getItem("whMode") === "2d" ? "2d" : "3d"; } catch { /* trình duyệt chặn lưu trữ */ }

const EXP = { ok: ["#2f9e72", "Còn hạn"], warn: ["#e0a12b", "Cận date"], bad: ["#d24d4d", "Hết hạn"] };
const ABC_COL = { A: ["#2563eb", "Hạng A (Chủ lực)"], B: ["#0d9488", "Hạng B (Trung bình)"], C: ["#8b5cf6", "Hạng C (Ít xuất)"] };
const ST_COL = {
  ready: ["#2f9e72", "Sẵn sàng xuất"],
  held: ["#d97706", "Đang giữ cho đơn SO"],
  blocked: ["#dc2626", "Cách ly QC / Đang khóa kiểm kê"],
};
const QC_NAME = { ok: ["Đạt chuẩn", "ok"], hold: ["Tạm giữ (Hold)", "warn"], quarantine: ["Cách ly QC", "bad"] };
const RAMP = [[214, 225, 248], [47, 98, 214]];   // mức đầy thấp -> cao (dưới 80%)
const no = (i) => String(i).padStart(2, "0");    // số ô 2 chữ số, khớp với nhãn kệ
const code = (b) => b.zone.code + "-" + no(b.bin);

function fullCoords(b) {
  const s = slot(b.bin, b.zone);
  const rCh = String.fromCharCode(64 + s.rack);
  return {
    ...s,
    rackCh: rCh,
    fullCode: `${b.zone.code}-A${no(s.rack)}-R${no(s.rack)}-S${no(s.bay)}-B${no(s.level)}`,
    spotText: `Dãy ${rCh} · Ô ${s.bay} · Tầng ${s.level}`,
  };
}

// Màu theo mức đầy của khu: xanh nhạt -> đậm, từ 80% vàng, từ 90% đỏ (cùng ngưỡng với capCls)
function fillColor(p) {
  const c = capCls(p);
  if (c) return EXP[c][0];
  const k = Math.min(1, p / 80);
  return `rgb(${RAMP[0].map((a, i) => Math.round(a + (RAMP[1][i] - a) * k)).join(",")})`;
}
const expOf = (b) => (b.exp < d.today ? "bad" : b.exp <= d.near ? "warn" : "ok");
const stOf = (b) => ((b.q_status && b.q_status !== "ok") || b.locked ? "blocked" : (b.reserved > 0 ? "held" : "ready"));

function colorOf(key) {
  const b = bins[key];
  if (!b) return "#c3cbd7";
  if (color === "abc") return (ABC_COL[b.abc || "B"] || ABC_COL.B)[0];
  if (color === "status") return ST_COL[stOf(b)][0];
  if (color === "fill") return fillColor(b.zone.pct);
  return EXP[expOf(b)][0];
}

function matchQuickFilter(b, filterKey) {
  if (filterKey === "near") return expOf(b) === "warn";
  if (filterKey === "expired") return expOf(b) === "bad";
  if (filterKey === "reserved") return b.reserved > 0;
  if (filterKey === "qc_lock") return (b.q_status && b.q_status !== "ok") || !!b.locked;
  if (filterKey === "abc_a") return (b.abc || "B") === "A";
  if (filterKey === "fragile") return !!b.fragile;
  return true;
}

// Các ô khớp bộ lọc (từ khóa + chip lọc nhanh + ngành hàng + khu đang chọn); không lọc gì thì trả null để 3D hiện rõ 100%
function found() {
  const t = plain(q.trim());
  const hasAnyFilter = !!t || qf !== "all" || !!catFilter || !!zone;
  if (!hasAnyFilter) return null;
  return new Set(Object.keys(bins).filter((k) => {
    const b = bins[k];
    if (zone && b.zone.code !== zone) return false;
    if (catFilter && (b.cat || "") !== catFilter) return false;
    if (!matchQuickFilter(b, qf)) return false;
    if (t) {
      const hay = plain([b.sku, b.name, b.cat, b.supplier, b.barcode, b.batch_no, code(b), fullCoords(b).fullCode].join(" "));
      if (!hay.includes(t)) return false;
    }
    return true;
  }));
}

function legend() {
  let base = "";
  if (color === "exp") base = Object.values(EXP).map(([c, t]) => `<span><i style="background:${c}"></i>${t}</span>`).join("");
  else if (color === "abc") base = Object.values(ABC_COL).map(([c, t]) => `<span><i style="background:${c}"></i>${t}</span>`).join("");
  else if (color === "status") base = Object.values(ST_COL).map(([c, t]) => `<span><i style="background:${c}"></i>${t}</span>`).join("");
  else base = `<span>0% <i class="ramp" style="background:linear-gradient(90deg,${fillColor(0)},${fillColor(79.9)})"></i> 80%</span>
     <span><i style="background:${EXP.warn[0]}"></i>Từ 80%</span><span><i style="background:${EXP.bad[0]}"></i>Từ 90%</span><span>Mức đầy tính theo khu</span>`;
  return base + `<span><i class="no"></i>Ô trống</span>`;
}

// ---------- Luồng hàng: xe, đơn, hàng lỗi ----------
const VK = { dry: "Xe thường", cold: "Xe lạnh" };
const DOCKS = 4;

export function docks(list, prefix) {
  return { docks: list.slice(0, DOCKS).map((x, i) => ({ ...x, dock: prefix + (i + 1) })), wait: Math.max(0, list.length - DOCKS) };
}

const sos = (l) => l.slice(0, 3).map((s) => s.so_no).join(", ") + (l.length > 3 ? ` +${l.length - 3}` : "");

function flows() {
  const f = d.flow || {}, out = {};
  const wait = (x) => ({ ...x, tip: x.tip + ", chờ cửa" });
  const ins = (f.inbound || []).map((p) => ({ key: "f:po:" + p.po_no, label: `${p.po_no} · ${p.sku}`, tip: `Xe nhập ${p.po_no}: ${p.sku}, ${num(p.qty)} thùng` }));
  const ship = {};
  for (const s of f.shipping || []) (ship[s.plate || "?"] ??= []).push(s);
  const outs = Object.entries(ship).map(([p, l]) => ({ key: "f:truck:" + p, label: `${p} · ${sos(l)}`, tip: `Xe ${p}: ${sos(l)}` }));
  const a = docks(ins, "N"), b = docks(outs, "X");
  out.inDocks = a.docks.map((x) => ({ ...x, tip: `${x.tip}, cửa ${x.dock}` })); out.inWait = a.wait;
  out.outDocks = b.docks.map((x) => ({ ...x, tip: `${x.tip}, cửa ${x.dock}` })); out.outWait = b.wait;
  const idle = (f.fleet || []).filter((v) => !v.busy && !ship[v.plate])
    .map((v) => ({ key: "f:truck:" + v.plate, label: v.plate, tip: `Xe ${v.plate} rảnh, ${v.driver}` }));
  out.yard = [...ins.slice(DOCKS).map(wait), ...outs.slice(DOCKS).map(wait), ...idle];
  if (f.topick?.length) out.topick = { key: "f:topick", n: f.topick.length, tip: `${num(f.topick.length)} đơn chờ soạn` };
  if (f.staged?.length) out.staged = f.staged.map((s) => ({ key: "f:so:" + s.so_no, tip: `${s.so_no}, ${s.customer}: ${s.sku}, ${num(s.qty)} thùng (hàng vẫn tính ở ô kệ)` }));
  const qData = f.quarantine || {}, exp = qData.expired || [], dmg = qData.dmg || [];
  const parts = [exp.length && `${num(exp.length)} lô hết hạn (đang ở kệ)`, dmg.length && `${num(dmg.reduce((t, x) => t + x.dmg, 0))} thùng hỏng khi nhận`].filter(Boolean);
  if (parts.length) out.qa = { key: "f:qa", label: parts.join(" · "), pallets: dmg.length };
  return out;
}

function place(k) {
  const x = [...(fl.inDocks || []), ...(fl.outDocks || [])].find((x) => x.key === k);
  if (x) return "Cửa " + x.dock;
  const i = (fl.yard || []).findIndex((x) => x.key === k);
  return i < 0 ? "Không rõ" : i < fl.inWait + fl.outWait ? "Chờ cửa, ở bãi 9" : "Bãi 9";
}

const soTable = (l) => table(["Số SO", "Khách", "SKU", "SL*", "Ngày giao"], l.map((s) =>
  `<tr><td>${esc(s.so_no)}</td><td>${esc(s.customer)}</td><td>${esc(s.sku)}</td><td class="r">${num(s.qty)}</td><td>${s.due ? dmy(s.due) : ""}</td></tr>`).join(""));
const NOTE = `<p class="note">Số cửa và chỗ đỗ là minh họa, xe xếp theo thứ tự</p>`;

function flowInfo(k) {
  const f = d.flow || {};
  if (k.startsWith("f:po:")) {
    const p = (f.inbound || []).find((x) => "f:po:" + x.po_no === k);
    return p ? `<h2>Xe nhập ${esc(p.po_no)}</h2><dl class="kv"><dt>Số PO</dt><dd>${esc(p.po_no)}</dd><dt>Sản phẩm</dt><dd><b>${esc(p.sku)}</b></dd>
      <dt>Số lượng</dt><dd>${num(p.qty)} thùng</dd><dt>Ngày dự kiến</dt><dd>${dmy(p.eta)}</dd><dt>Chỗ đỗ</dt><dd>${esc(place(k))}</dd></dl>${NOTE}` : "";
  }
  if (k.startsWith("f:truck:")) {
    const p = k.slice(8), v = (f.fleet || []).find((x) => x.plate === p), l = (f.shipping || []).filter((s) => (s.plate || "?") === p);
    if (!v && !l.length) return "";
    return `<h2>Xe ${esc(p)}</h2><dl class="kv"><dt>Biển số</dt><dd>${esc(p)}</dd><dt>Tài xế</dt><dd>${esc(v?.driver ?? "Không rõ")}</dd>
      <dt>Loại xe</dt><dd>${esc(VK[v?.kind] ?? v?.kind ?? "Không rõ")}</dd><dt>Chỗ đỗ</dt><dd>${esc(place(k))}</dd></dl>
      <h3>Đơn đang giao (${l.length})</h3>${l.length ? soTable(l) : `<p class="note">Xe đang rảnh</p>`}${NOTE}`;
  }
  if (k === "f:topick" && f.topick?.length) return `<h2>Bàn soạn hàng</h2><p class="note">${num(f.topick.length)} đơn chờ soạn</p>${soTable(f.topick)}`;
  if (k.startsWith("f:so:")) {
    const s = (f.staged || []).find((x) => "f:so:" + x.so_no === k);
    return s ? `<h2>Pallet tập kết ${esc(s.so_no)}</h2><dl class="kv"><dt>Số SO</dt><dd>${esc(s.so_no)}</dd><dt>Khách</dt><dd>${esc(s.customer)}</dd>
      <dt>Sản phẩm</dt><dd><b>${esc(s.sku)}</b></dd><dt>Số lượng</dt><dd>${num(s.qty)} thùng</dd><dt>Ngày giao</dt><dd>${dmy(s.due)}</dd></dl>
      <p class="note">Hàng vẫn tính tồn ở ô kệ (đã giữ) cho tới khi xuất</p>` : "";
  }
  if (k === "f:qa" && fl.qa) {
    const qData = f.quarantine || {}, exp = qData.expired || [], dmg = qData.dmg;
    return `<h2>Hàng lỗi & trả về</h2><p class="note">${esc(fl.qa.label)}</p>
      <h3>Lô hết hạn (${exp.length})</h3>${table(["Vị trí", "Số lô", "SKU", "SL*", "Hạn dùng"], exp.map((b) =>
        `<tr><td>${loc(b.zone, b.bin)}</td><td>${esc(b.batch_no)}</td><td>${esc(b.sku)}</td><td class="r">${num(b.qty)}</td><td>${dmy(b.exp)}</td></tr>`).join(""))}
      ${dmg?.length ? `<h3>PO có hàng hỏng khi nhận (${dmg.length})</h3>${table(["Số PO", "SKU", "Hỏng*"], dmg.map((x) =>
        `<tr><td>${esc(x.po_no)}</td><td>${esc(x.sku)}</td><td class="r">${num(x.dmg)} thùng</td></tr>`).join(""))}` : ""}`;
  }
  return "";
}

// HUD Tooltip chi tiết khi rê chuột qua khối hàng trên kệ 3D
function buildTipHtml(b) {
  const fc = fullCoords(b);
  const av = Math.max(0, b.qty - b.reserved);
  const leftTxt = b.left_days < 0 ? `Quá hạn ${-b.left_days} ngày` : `Còn ${b.left_days} ngày (${b.shelf_pct}%)`;
  const [qlb] = QC_NAME[b.q_status || "ok"] || ["Đạt chuẩn"];
  return `<div><b>📍 ${esc(code(b))}</b> · ${esc(fc.spotText)} · <b>Hạng ${esc(b.abc || "B")}</b></div>
    <div style="margin-top:2px"><b>${esc(b.sku)}</b> — ${esc(b.name)}</div>
    <div class="tp-sub">Ngành: ${esc(b.cat || "-")} · Lô: <b>${esc(b.batch_no)}</b> · ${esc(qlb)}${b.locked ? " · 🔒 Khóa KK" : ""}</div>
    <div class="tp-row">
      <span>HSD: <b>${esc(dmy(b.exp))}</b> (${esc(leftTxt)})</span>
      <span>KD: <b>${num(av)}/${num(b.qty)}</b> ${esc(b.unit || "th")}</span>
    </div>`;
}

// Thanh chip lọc nhanh trên đầu sơ đồ
function renderSubbar() {
  const allBins = Object.values(bins);
  const chips = [
    ["all", `Tất cả trên kệ (${allBins.length})`],
    ["near", `⚠ Cận date (${allBins.filter((b) => matchQuickFilter(b, "near")).length})`],
    ["expired", `🔴 Hết hạn (${allBins.filter((b) => matchQuickFilter(b, "expired")).length})`],
    ["reserved", `📌 Đang giữ SO (${allBins.filter((b) => matchQuickFilter(b, "reserved")).length})`],
    ["qc_lock", `🔒 Cách ly / Khóa (${allBins.filter((b) => matchQuickFilter(b, "qc_lock")).length})`],
    ["abc_a", `⭐ Hạng A (${allBins.filter((b) => matchQuickFilter(b, "abc_a")).length})`],
    ["fragile", `🍷 Dễ vỡ (${allBins.filter((b) => matchQuickFilter(b, "fragile")).length})`],
  ];
  const cats = [...new Set(allBins.map((b) => b.cat).filter(Boolean))].sort();
  return chips.map(([k, label]) =>
    `<button type="button" class="wh-chip ${qf === k ? "on" : ""}" onclick="whQuickFilter('${k}')">${esc(label)}</button>`,
  ).join("")
    + `<select style="min-height:30px;padding:3px 8px;font-size:.78rem;margin-left:4px" onchange="whCatFilter(this.value)" aria-label="Lọc theo ngành hàng">
        <option value="">Tất cả ngành hàng (${cats.length})</option>
        ${cats.map((c) => `<option value="${esc(c)}" ${catFilter === c ? "selected" : ""}>${esc(c)}</option>`).join("")}
      </select>`
    + (mode === "3d"
      ? `<button type="button" class="wh-chip ${showLabels3d ? "on" : ""}" style="margin-left:auto" onclick="whToggleLabels()">🏷 Nhãn SKU trên kệ 3D: ${showLabels3d ? "Bật" : "Tắt"}</button>`
      : "");
}

// Danh sách khu bên trái
const zoneList = () => `<button type="button" aria-pressed="${!zone}" onclick="whZone('')"><span class="nm" style="margin:0">Toàn kho (${Object.keys(bins).length} ô có hàng)</span></button>`
  + d.zones.map((z) => `<button type="button" aria-pressed="${zone === z.code}" onclick="whZone('${z.code}')">
    <span class="nm"><span>${esc(z.name)}</span>${loc(z.code)}</span><div class="track"><div class="fill ${capCls(z.pct)}" style="width:${Math.min(z.pct, 100)}%"></div></div>
    <small>${num(z.used)} / ${num(z.cap)} thùng, ${num(z.pct)}% · ${(z.items || []).length}/${z.bins} ô</small>
    <small data-cl="${esc(z.code)}" class="${climTxt(z)[0]}">${climTxt(z)[1]}</small></button>`).join("");

function climTxt(z) {
  const ok = z.temp >= z.tmin && z.temp <= z.tmax;
  return [ok ? "" : "bad", `${num(z.temp)}°C, ẩm ${num(z.hum)}%${z.state === "lost" ? ", mất tín hiệu" : ok ? "" : ", ngoài ngưỡng"}`];
}

window.addEventListener("climate", (e) => {
  for (const z of e.detail) {
    const k = d?.zones?.find((x) => x.code === z.code);
    if (k) Object.assign(k, { temp: z.temp, hum: z.hum });
    const el = document.querySelector(`[data-cl="${CSS.escape(z.code)}"]`);
    if (!el) continue;
    [el.className, el.textContent] = climTxt(z);
  }
});

// Khung bên phải: Hồ sơ chi tiết đầy đủ của ô đang chọn HOẶC Danh mục định vị nhanh hàng hóa trong kho (bấm là bay tới kệ 3D)
function info() {
  const b = bins[sel], f = found(), x = sel?.startsWith("f:") && flowInfo(sel);
  const activeKeys = f ? [...f] : Object.keys(bins);

  if (x) {
    return `<div style="margin-bottom:8px"><button type="button" class="btn sm ghost" onclick="whPick(null)">← Danh mục hàng trên kệ (${activeKeys.length})</button></div>` + x;
  }

  if (b) {
    const fc = fullCoords(b);
    const av = Math.max(0, b.qty - b.reserved);
    const [qlb, qcls] = QC_NAME[b.q_status || "ok"] || [b.q_status, ""];
    const siblings = Object.entries(bins).filter(([k, ob]) => ob.sku === b.sku && k !== sel);
    const totalVal = (b.qty || 0) * (b.price || 0);
    const totalKg = ((b.qty || 0) * (b.weight_kg || 10)).toFixed(1);
    const leftTxt = b.left_days < 0
      ? `<b style="color:var(--bad)">Đã quá hạn ${-b.left_days} ngày</b>`
      : `Còn <b>${b.left_days} ngày</b> (${b.shelf_pct}% vòng đời)`;

    return `<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:10px">
        <button type="button" class="btn sm ghost" onclick="whPick(null)">← Danh sách (${activeKeys.length})</button>
        ${mode === "3d" ? `<button type="button" class="btn sm" onclick="whFocusBin('${sel}')">🎯 Cận cảnh kệ 3D</button>` : ""}
      </div>

      <div class="pane" style="margin-bottom:12px;background:var(--primary-bg);border-color:#bfdbfe">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
          <div><b style="font-size:1.05rem">${loc(b.zone.code, b.bin)}</b> · <b>${esc(b.zone.name)}</b></div>
          <span class="tag info">Hạng ${esc(b.abc || "B")}</span>
        </div>
        <div style="font-family:var(--mono);font-size:.78rem;color:var(--primary);font-weight:700;margin-top:4px">${esc(fc.fullCode)}</div>
        <small style="color:var(--text-2)">${esc(fc.spotText)}</small>
      </div>

      <h2 style="font-size:1rem;margin:0 0 4px">${esc(b.sku)} — ${esc(b.name)}</h2>
      <div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:10px">
        <span class="tag ${qcls}">${esc(qlb)}</span>
        ${expTag(b.exp, d.today, d.near)}
        ${b.locked ? `<span class="tag bad">🔒 Đang khóa kiểm kê</span>` : ""}
        ${b.fragile ? `<span class="tag warn">🍷 Dễ vỡ</span>` : ""}
      </div>

      <dl class="kv">
        <dt>Ngành hàng</dt><dd>${esc(b.cat || "Chưa phân loại")}</dd>
        <dt>Nhà cung cấp</dt><dd>${esc(b.supplier || "-")}</dd>
        <dt>Mã vạch EAN-13</dt><dd><code>${esc(b.barcode || b.sku)}</code></dd>
        <dt>Quy cách thùng</dt><dd>${b.pack ? `${b.pack} đv / ${esc(b.unit)}` : esc(b.unit || "thùng")}${b.dims ? ` · ${esc(b.dims)} cm` : ""}</dd>
        <dt>Số lô &amp; HSD</dt><dd><b>${esc(b.batch_no)}</b> · ${dmy(b.exp)}<br><small>${leftTxt}</small></dd>
        <dt>Thực có / Đã giữ</dt><dd><b>${num(b.qty)}</b> / ${num(b.reserved)} ${esc(b.unit || "thùng")}</dd>
        <dt>Tồn khả dụng</dt><dd><b style="color:var(--ok);font-size:.95rem">${num(av)} ${esc(b.unit || "thùng")}</b></dd>
        <dt>Giá trị &amp; Tải</dt><dd><b>${vnd(totalVal)}</b> <small>(${num(totalKg)} kg)</small></dd>
      </dl>

      ${hbar("Vòng đời hạn dùng còn lại", b.shelf_pct || 0, `${b.shelf_pct || 0}%`, b.left_days < 0 ? "bad" : (b.left_days <= 30 ? "warn" : "top-v"))}

      ${(b.held_sos || []).length ? `
        <h3>Đơn bán đang giữ hàng tại ô này (${b.held_sos.length})</h3>
        <ul class="list" style="font-size:.8125rem">
          ${b.held_sos.map((s) => `<li style="padding:6px 0"><b>${esc(s.so_no)}</b> · ${esc(s.customer)} — <b>${num(s.qty)} th</b></li>`).join("")}
        </ul>` : ""}

      ${siblings.length ? `
        <h3>Ô kệ khác cùng mã ${esc(b.sku)} (${siblings.length} vị trí)</h3>
        <div class="wh-bin-pills">
          ${siblings.map(([k, sb]) => `<button type="button" class="wh-bin-pill" onclick="whFocusBin('${k}')">${esc(code(sb))} · ${num(sb.qty)} th</button>`).join("")}
        </div>` : ""}

      <h3>Môi trường khu ${esc(b.zone.name)}</h3>
      ${hbar("Mức lấp đầy khu", b.zone.pct, num(b.zone.pct) + "%", capCls(b.zone.pct))}
      <dl class="kv" style="margin-top:8px">
        <dt>Nhiệt độ hiện tại</dt><dd><b>${num(b.zone.temp)}°C</b> (chuẩn ${b.zone.tmin}..${b.zone.tmax}°C)</dd>
        <dt>Độ ẩm</dt><dd>${num(b.zone.hum)}%</dd>
      </dl>
      ${can("inv.view") ? `<a class="btn sm ghost" style="width:100%;margin-top:14px;justify-content:center" href="#/inv">Mở điều phối lô tại trang Tồn kho →</a>` : ""}`;
  }

  // Khi chưa chọn ô cụ thể: hiển thị Danh mục định vị nhanh hàng hóa trong kho (Bấm để bay camera 3D tới đúng ô kệ)
  const items = activeKeys.map((k) => [k, bins[k]]).filter(([, v]) => !!v);
  const totQty = items.reduce((s, [, v]) => s + v.qty, 0);

  let listHtml = "";
  if (!items.length) {
    listHtml = `<div class="empty" style="padding:20px 8px">Không có lô hàng nào khớp điều kiện lọc/tìm kiếm hiện tại.<br>
      <button type="button" class="btn sm ghost" style="margin-top:8px" onclick="whResetFilters()">Xóa bộ lọc</button></div>`;
  } else if (dirTab === "sku") {
    const bySku = new Map();
    for (const [k, it] of items) {
      let g = bySku.get(it.sku);
      if (!g) {
        g = { sku: it.sku, name: it.name, cat: it.cat, abc: it.abc || "B", unit: it.unit || "thùng", totQty: 0, totAv: 0, bins: [] };
        bySku.set(it.sku, g);
      }
      g.totQty += it.qty;
      g.totAv += Math.max(0, it.qty - it.reserved);
      g.bins.push([k, it]);
    }
    listHtml = [...bySku.values()].sort((a, b2) => a.sku.localeCompare(b2.sku)).map((g) => `
      <div class="wh-dir-item" onclick="whFocusBin('${g.bins[0][0]}')">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
          <b>${esc(g.sku)} <span class="tag" style="margin-left:3px">Hạng ${esc(g.abc)}</span></b>
          <span style="font-size:.8rem">KD <b>${num(g.totAv)}</b>/${num(g.totQty)} ${esc(g.unit)}</span>
        </div>
        <div style="font-size:.82rem;margin-top:2px;font-weight:500">${esc(g.name)}</div>
        <small style="color:var(--muted);display:block">${esc(g.cat || "")} · Nằm tại <b>${g.bins.length} ô kệ</b> (bấm để định vị 3D):</small>
        <div class="wh-bin-pills">
          ${g.bins.map(([k, bi]) => `<span class="wh-bin-pill" onclick="event.stopPropagation(); whFocusBin('${k}')">📍 ${esc(code(bi))} (${num(bi.qty)})</span>`).join("")}
        </div>
      </div>`).join("");
  } else {
    items.sort(([, a], [, b2]) => a.left_days - b2.left_days);
    listHtml = items.map(([k, it]) => {
      const fc = fullCoords(it);
      return `<button type="button" class="wh-dir-item" onclick="whFocusBin('${k}')">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
          <span><b>📍 ${esc(code(it))}</b> <small style="color:var(--muted)">(${esc(fc.spotText)})</small></span>
          ${expTag(it.exp, d.today, d.near)}
        </div>
        <div style="font-size:.83rem;margin-top:3px"><b>${esc(it.sku)}</b> — ${esc(it.name)}</div>
        <div style="display:flex;justify-content:space-between;font-size:.76rem;color:var(--text-2);margin-top:3px">
          <span>Lô: <b>${esc(it.batch_no)}</b> · HSD ${dmy(it.exp)}</span>
          <b>${num(it.qty)} ${esc(it.unit || "thùng")}</b>
        </div>
      </button>`;
    }).join("");
  }

  return `<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:6px">
      <h2 style="margin:0;font-size:1rem">Định vị hàng hóa (${items.length} ô)</h2>
      <small style="color:var(--text-2);font-weight:600">${num(totQty)} thùng</small>
    </div>
    <p class="note" style="margin:0 0 8px;font-size:.78rem">Bấm vào bất kỳ sản phẩm hoặc mã vị trí nào bên dưới để <b>camera 3D tự động bay tới và cắm ghim định vị</b> ngay trên kệ.</p>
    <div class="tabs" style="margin-bottom:10px;padding-bottom:6px">
      <button type="button" class="${dirTab === "sku" ? "on" : ""}" style="min-height:30px;padding:4px 10px;font-size:.78rem" onclick="whDirTab('sku')">Gom theo Mã SKU</button>
      <button type="button" class="${dirTab === "bin" ? "on" : ""}" style="min-height:30px;padding:4px 10px;font-size:.78rem" onclick="whDirTab('bin')">Theo từng Ô kệ / FEFO</button>
    </div>
    <div>${listHtml}</div>`;
}

// Sơ đồ 2D: mỗi khu 1 lưới ô, số ô theo kệ của khu
function html2d() {
  const f = found();
  return `<div class="wh-2d">${d.zones.filter((z) => !zone || z.code === zone).map((z) => {
    let cells = "";
    for (let i = 1; i <= z.bins; i++) {
      const k = z.code + i, b = bins[k];
      cells += b ? `<button class="bin has ${f && !f.has(k) ? "dim" : ""}" aria-pressed="${sel === k}" style="--c:${colorOf(k)}" onclick="whPick('${k}')"
          title="${spot(i, z)}: ${esc(b.sku)} - ${esc(b.name)} (Lô ${esc(b.batch_no)}, ${num(b.qty)} thùng)"><span class="no">${no(i)} · ${esc(b.abc || "B")}</span><span><span class="sk"><b>${esc(b.sku)}</b></span><span class="q">${num(b.qty)}</span></span></button>`
        : `<button class="bin" disabled title="${spot(i, z)}: trống"><span class="no">${no(i)}</span></button>`;
    }
    return `<section><h2>${esc(z.name)} ${loc(z.code)}</h2><div class="bins">${cells}</div></section>`;
  }).join("")}</div>`;
}

function sync() {
  const set = (id, h) => { const el = document.getElementById(id); if (el) el.innerHTML = h; };
  set("whZones", zoneList());
  set("whInfo", info());
  set("whLegend", legend());
  set("whSubbar", renderSubbar());
  segSet(document.getElementById("whMode"), mode);
  segSet(document.getElementById("whColor"), color);
}

function apply() {
  const f = found();
  if (view3d) {
    view3d.paint(colorOf);
    view3d.dim(f);
    view3d.setLabels(showLabels3d);
    view3d.select(sel);
  } else if (mode === "2d") {
    document.getElementById("whStage").innerHTML = html2d();
  }
  sync();
}

function drop() { turn++; if (view3d) view3d.dispose(); view3d = null; }

async function stage() {
  drop();
  const my = turn, el = document.getElementById("whStage");
  el.classList.toggle("is3d", mode === "3d");
  if (mode === "2d") return apply();
  el.innerHTML = `<div class="wh-load">Đang tải mô hình 3D</div>`;
  sync();
  try {
    const { mount } = await import("../wh3d.js");
    if (my !== turn || !el.isConnected) return;
    el.innerHTML = "";
    view3d = mount(el, {
      zones: d.zones.map((z) => ({ code: z.code, name: z.name, sub: `${z.code}  ${num(z.pct)}%`, racks: z.racks, bays: z.bays, levels: z.levels })),
      loads: Object.entries(bins).map(([key, b]) => ({
        key,
        zone: b.zone.code,
        bin: b.bin,
        shortLabel: `${b.sku} · ${b.qty}`,
        pinLines: [`📍 ${code(b)} · ${b.sku} (${num(b.qty)} ${b.unit || "th"})`, `${b.name.slice(0, 34)}${b.name.length > 34 ? "…" : ""}`],
        tip: `${code(b)}, ${spot(b.bin, b.zone)}: ${b.sku}, ${num(b.qty)} thùng`,
        tipHtml: buildTipHtml(b),
      })),
      flow: fl,
    }, whPick);
    const out = view3d.outside ? `. ${view3d.outside} lô nằm ngoài sơ đồ` : "";
    el.insertAdjacentHTML("beforeend", `<div class="wh-note">Rê chuột lên kệ để xem thẻ thông tin nhanh · Bấm sản phẩm bên phải để camera bay tới tận ô kệ${out}</div>`);
    if (zone) view3d.focus(zone);
    apply();
    if (sel && bins[sel]) view3d.focusBin(sel);
  } catch (x) {
    if (my !== turn || !el.isConnected) return;
    console.warn("Không mở được 3D:", x);
    mode = "2d";
    el.classList.remove("is3d");
    toast("Không mở được 3D, đang hiện sơ đồ 2D", false);
    apply();
  }
}

// ---------- Thao tác (gọi từ onclick trong HTML) ----------
function whMode(v) {
  if (v === mode) return;
  mode = v;
  try { localStorage.setItem("whMode", v); } catch { /* bỏ qua */ }
  stage();
}
function whColor(v) { color = v; apply(); }
function whZone(v) {
  zone = v;
  if (bins[sel] && v && bins[sel].zone.code !== v) sel = null;
  if (view3d) view3d.focus(v);
  apply();
}
function whPick(k) { sel = k === sel ? null : k; apply(); }
function whFocusBin(k) {
  if (!bins[k]) return;
  sel = k;
  apply();
  if (view3d) view3d.focusBin(k);
}
function whFind(v) {
  q = v;
  if (sel && bins[sel]) {
    const f = found();
    if (f && !f.has(sel)) sel = null;
  }
  apply();
}
function whQuickFilter(k) { qf = qf === k && k !== "all" ? "all" : k; sel = null; apply(); }
function whCatFilter(v) { catFilter = v; sel = null; apply(); }
function whDirTab(t) { dirTab = t; sync(); }
function whToggleLabels() { showLabels3d = !showLabels3d; apply(); }
function whResetFilters() {
  q = ""; qf = "all"; catFilter = ""; zone = ""; sel = null;
  const inp = document.getElementById("whSearchInput");
  if (inp) inp.value = "";
  if (view3d) view3d.focus("");
  apply();
}
function whScanLocate() {
  openScanModal((res) => {
    const p = res?.product;
    if (!p) return toast("Không nhận diện được SKU trong ảnh — hãy thử lại", false);
    q = p.sku;
    qf = "all";
    catFilter = "";
    zone = "";
    const inp = document.getElementById("whSearchInput");
    if (inp) inp.value = q;
    const f = found();
    const firstKey = f && f.size ? [...f][0] : null;
    if (!firstKey) {
      apply();
      return toast(`Đã nhận diện ${p.sku} (${p.name}) nhưng hiện chưa có lô nào nằm trên kệ`, false);
    }
    toast(`Đã định vị ${p.sku} tại ${f.size} ô kệ — đang đưa camera tới ${code(bins[firstKey])}!`);
    whFocusBin(firstKey);
  });
}

Object.assign(window, {
  whMode, whColor, whZone, whPick, whFocusBin, whFind,
  whQuickFilter, whCatFilter, whDirTab, whToggleLabels, whResetFilters, whScanLocate,
});

async function render() {
  d = await api("/layout");
  bins = {};
  for (const z of d.zones) for (const b of z.items) bins[z.code + b.bin] = { ...b, zone: z };
  fl = flows();
  q = params().get("q") ?? "";
  zone = ""; qf = "all"; catFilter = ""; sel = null;
  if (q) {
    const f = found();
    if (f && f.size === 1) sel = [...f][0];
  }
  return `<div class="wh-bar"><h1>Sơ đồ kho</h1>
      <input id="whSearchInput" type="search" value="${esc(q)}" placeholder="Tìm mã SKU, tên SP, ngành hàng, NCC, barcode, số lô, kệ..." aria-label="Tìm kiếm hàng hóa trên sơ đồ kho" oninput="whFind(this.value)">
      ${can("vision.scan") ? `<button type="button" class="btn sm ghost" onclick="whScanLocate()">📷 Quét ảnh tìm kệ</button>` : ""}
      <span id="whColor">${seg("Tô màu theo", [["exp", "Hạn dùng"], ["abc", "Hạng ABC"], ["status", "Trạng thái"], ["fill", "Mức đầy"]], color, "whColor")}</span>
      <span id="whMode">${seg("Chế độ xem", [["2d", "2D"], ["3d", "3D"]], mode, "whMode")}</span></div>
    <div class="wh-subbar" id="whSubbar"></div>
    <div class="wh"><nav class="card wh-zones" id="whZones" aria-label="Khu kho"></nav>
      <div class="card wh-view"><div class="wh-stage" id="whStage"></div><div class="wh-legend" id="whLegend"></div></div>
      <aside class="card wh-info" id="whInfo" aria-live="polite"></aside></div>`;
}

export const page = { perm: ["map.view"], id: "map", name: "Sơ đồ kho", desc: "Tìm kiếm & định vị hàng 2D, 3D", icon: "map", wide: true, render, after: stage, leave: drop };
