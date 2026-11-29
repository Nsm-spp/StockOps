const $ = (s) => document.querySelector(s);

let apiConfigLoaded = false;

async function post(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  return res.json();
}

function drawSpark(z) {
  const pts = z.history || [];
  const w = 320, h = 68, pad = 6;
  if (pts.length < 2) return `<svg class="spark" viewBox="0 0 ${w} ${h}"></svg>`;

  const temps = pts.map((p) => p.temp);
  const lo = Math.min(z.tmin - 2, ...temps);
  const hi = Math.max(z.tmax + 2, ...temps);
  const span = Math.max(1, hi - lo);
  const yOf = (v) => pad + ((hi - v) / span) * (h - pad * 2);
  const xOf = (i) => pad + (i / (pts.length - 1)) * (w - pad * 2);

  const yMax = yOf(z.tmax);
  const yMin = yOf(z.tmin);
  const poly = pts.map((p, i) => `${xOf(i).toFixed(1)},${yOf(p.temp).toFixed(1)}`).join(" ");
  const color = z.status === "critical" ? "#ef4444" : z.status === "warn" ? "#f59e0b" : "#38bdf8";

  return `
    <svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
      <rect x="0" y="${Math.min(yMax, yMin)}" width="${w}" height="${Math.abs(yMin - yMax)}" fill="rgba(34,197,94,0.08)" />
      <line x1="0" y1="${yMax}" x2="${w}" y2="${yMax}" stroke="rgba(239,68,68,0.45)" stroke-dasharray="3,3" />
      <line x1="0" y1="${yMin}" x2="${w}" y2="${yMin}" stroke="rgba(56,189,248,0.45)" stroke-dasharray="3,3" />
      <polyline fill="none" stroke="${color}" stroke-width="2" points="${poly}" />
    </svg>`;
}

function statusText(st) {
  if (st === "critical") return "Vượt ngưỡng";
  if (st === "warn") return "Cảnh báo sớm";
  return "Ổn định";
}

// Dòng "Edge AIoT": tốc độ °C/phút và dự báo vượt ngưỡng
function edgeHtml(z) {
  const rateStr = `${z.rate_c_per_min >= 0 ? "+" : ""}${z.rate_c_per_min.toFixed(3)} °C/phút`;
  let etaStr = "Xu hướng ổn định";
  if (z.status === "critical") {
    etaStr = `Đã vượt ngưỡng (${z.breach_dir === "high" ? "quá nóng" : "quá lạnh"})`;
  } else if (z.eta_breach_min !== null) {
    etaStr = `Dự báo vượt ngưỡng sau ~<strong>${z.eta_breach_min} phút</strong>`;
  }
  return `<div>Edge AIoT: <strong>${rateStr}</strong> · ${etaStr}</div>`;
}

// Các nút sự cố của 1 khu: [sự cố, chữ, đang bật?]. Xả đá chỉ có ở kho mát, kho đông
function acts(z) {
  const out = [
    ["door_open", z.door_open_sec > 0 ? `Đóng cửa (${Math.ceil(z.door_open_sec)}s)` : "Mở cửa kho", z.door_open_sec > 0],
    ["compressor_fault", z.compressor_fault ? "Sửa máy nén" : "Hỏng máy nén", z.compressor_fault],
  ];
  if (z.code === "CHL" || z.code === "FRZ") {
    out.push(["defrost", z.defrost_sec > 0 ? `Tắt xả đá (${Math.ceil(z.defrost_sec)}s)` : "Xả đá", z.defrost_sec > 0]);
  }
  return out;
}

// Vẽ thẻ 1 khu lần đầu; các lần sau chỉ đổi số, màu, chữ tại chỗ (updateZone) để không giật, không bấm hụt nút
function renderZone(z) {
  return `
    <article class="zone-card ${z.status}" data-code="${z.code}">
      <div class="zone-head">
        <div>
          <div class="zone-title">${z.code} · ${z.name}</div>
          <div class="sensor-id">${z.sensor_id}</div>
        </div>
        <span class="badge ${z.status}">${statusText(z.status)}</span>
      </div>
      <div class="metrics">
        <div class="temp-val">${z.temp.toFixed(2)}°C</div>
        <div class="hum-val">${z.hum.toFixed(1)}% RH</div>
      </div>
      <div class="range-info">
        <span>Ngưỡng: ${z.tmin}°C .. ${z.tmax}°C</span>
        <span>Mục tiêu: ${z.setpoint}°C</span>
      </div>
      ${drawSpark(z)}
      <div class="edge-box">${edgeHtml(z)}</div>
      <div class="zone-actions">${acts(z).map(([a, t, on]) =>
        `<button class="btn ${on ? "warn active" : ""}" data-act="${a}" data-zone="${z.code}" data-active="${!on}">${t}</button>`).join("")}</div>
    </article>`;
}

function updateZone(c, z) {
  c.className = `zone-card ${z.status}`;
  const b = c.querySelector(".badge");
  b.className = `badge ${z.status}`;
  b.textContent = statusText(z.status);
  c.querySelector(".temp-val").textContent = `${z.temp.toFixed(2)}°C`;
  c.querySelector(".hum-val").textContent = `${z.hum.toFixed(1)}% RH`;
  c.querySelector(".spark").outerHTML = drawSpark(z);
  const e = edgeHtml(z);
  if (c.querySelector(".edge-box").innerHTML !== e) c.querySelector(".edge-box").innerHTML = e;
  const btns = c.querySelectorAll(".zone-actions [data-act]");
  acts(z).forEach(([, t, on], i) => {
    const btn = btns[i];
    if (!btn) return;
    btn.textContent = t;
    btn.className = `btn ${on ? "warn active" : ""}`;
    btn.dataset.active = String(!on);
  });
}

const cards = {};   // mã khu -> thẻ đã vẽ

function render(data) {
  const { clock, warehouse, ingest } = data;
  $("#sim-time").textContent = clock.sim_time.replace("T", " ");
  $("#btn-pause").textContent = clock.paused ? "Tiếp tục" : "Tạm dừng";
  document.querySelectorAll("#speed-group .speed").forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.speed) === clock.speed);
  });

  const btnPow = $("#btn-power");
  btnPow.classList.toggle("active", warehouse.power_outage);
  btnPow.textContent = warehouse.power_outage ? "Khôi phục điện" : "Mất điện toàn kho";

  $("#lbl-amb-t").textContent = `${warehouse.ambient.base_temp.toFixed(1)}°C`;
  $("#lbl-diu-t").textContent = warehouse.ambient.diurnal_temp.toFixed(1);
  $("#lbl-amb-h").textContent = `${warehouse.ambient.base_hum.toFixed(0)}%`;
  $("#lbl-diu-h").textContent = warehouse.ambient.diurnal_hum.toFixed(0);

  const grid = $("#zones-grid");
  for (const z of warehouse.zones) {
    if (cards[z.code]) updateZone(cards[z.code], z);
    else {
      grid.insertAdjacentHTML("beforeend", renderZone(z));
      cards[z.code] = grid.lastElementChild;
    }
  }

  if (!apiConfigLoaded) {
    $("#inp-url").value = ingest.target_url.replace(/\/api\/ingest\/sensor$/, "");
    $("#chk-push").checked = ingest.enabled;
    apiConfigLoaded = true;
  }

  const badge = $("#api-badge");
  if (!ingest.enabled) {
    badge.className = "badge";
    badge.textContent = "Đang tắt đẩy tự động";
  } else if (ingest.last_error) {
    badge.className = "badge warn";
    badge.textContent = `Lỗi kết nối (${ingest.last_status || "offline"})`;
  } else {
    badge.className = "badge ok";
    badge.textContent = "Đang đẩy dữ liệu";
  }

  $("#api-stats").textContent =
    `Đã gửi: ${ingest.sent_batches} lô (${ingest.sent_records} bản ghi) · Lỗi: ${ingest.failed_batches}` +
    (ingest.last_error ? ` · Lỗi gần nhất: ${ingest.last_error}` : "");
  $("#payload-preview").textContent = JSON.stringify(ingest.last_payload || {}, null, 2);
}

// Hỏi trạng thái 4 lần/giây (khớp 4 nhịp/giây của máy mô phỏng); lần trước chưa xong thì bỏ qua
let busy = false;
async function refresh() {
  if (busy) return;
  busy = true;
  try {
    const res = await fetch("/api/sim/state");
    if (res.ok) render(await res.json());
  } catch (_) {} finally { busy = false; }
}

$("#btn-pause").onclick = async () => {
  const paused = $("#btn-pause").textContent === "Tạm dừng";
  await post("/api/sim/clock", { paused });
  refresh();
};

$("#speed-group").onclick = async (e) => {
  const btn = e.target.closest(".speed");
  if (!btn) return;
  await post("/api/sim/clock", { speed: Number(btn.dataset.speed) });
  refresh();
};

$("#btn-reset").onclick = async () => {
  await post("/api/sim/clock", { reset: true });
  refresh();
};

$("#btn-power").onclick = async () => {
  const active = !$("#btn-power").classList.contains("active");
  await post("/api/sim/event", { event: "power_outage", active });
  refresh();
};

$("#rng-amb-t").onchange = async (e) => {
  await post("/api/sim/ambient", { temp: Number(e.target.value) });
  refresh();
};

$("#rng-amb-h").onchange = async (e) => {
  await post("/api/sim/ambient", { hum: Number(e.target.value) });
  refresh();
};

$("#zones-grid").onclick = async (e) => {
  const btn = e.target.closest("[data-act]");
  if (!btn) return;
  await post("/api/sim/event", {
    event: btn.dataset.act,
    zone: btn.dataset.zone,
    active: btn.dataset.active === "true",
    duration_sec: 240,
  });
  refresh();
};

$("#btn-save-api").onclick = async () => {
  await post("/api/sim/target", {
    base_url: $("#inp-url").value,
    ingest_key: $("#inp-key").value || undefined,
    enabled: $("#chk-push").checked,
  });
  refresh();
};

$("#btn-push-now").onclick = async () => {
  await post("/api/sim/target", {
    base_url: $("#inp-url").value,
    ingest_key: $("#inp-key").value || undefined,
    push_now: true,
  });
  refresh();
};

refresh();
setInterval(refresh, 250);
