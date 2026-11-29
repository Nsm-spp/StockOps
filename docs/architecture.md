# StockOps — Architecture

> Generated on 2026-11-20 | Momento: **validate** — prototype chạy local, 1 dev, đang chuẩn bị mở rộng sang AI Agent + mô phỏng + ML

## Hiện trạng (cập nhật 2026-11-26)

Phần lớn tài liệu này là **kế hoạch**. Bảng dưới là những gì đang có thật trong code.

| Phần | Đang có | Chưa có |
|---|---|---|
| WMS | PO → nhận hàng thành lô → đơn bán → soạn FEFO → xuất → giao; cảnh báo, KPI, gợi ý đặt hàng. Quy trình vận hành (ADR-023): kế hoạch nhập ASN/Dock/thẻ cổng, kiểm nhiệt độ và từ chối tại Dock, cách ly QC, kiểm kê theo rủi ro, điều chuyển 2 đầu, đối chiếu 3 chiều theo % HSD kênh, ghép chuyến LIFO, quét mã lên xe, đọc file Excel PO/SO; chat nội bộ + nhật ký thao tác | Mã QR in thật, nhiệt độ thùng xe từ cảm biến |
| Quyền | Đăng nhập, 5 role, 21 quyền trong `wms/roles.py`; `guard()` chặn mặc định; nhật ký lọc theo `AUDIT_PERM` | — |
| Giao diện | 10 trang JS thuần trong `static/` (gồm Quét ảnh SKU, Phối hợp), menu dọc bên trái, cảnh báo nổi (admin, lưu kho), kho 3D chữ U | `web/` (Next.js, tùy chọn) |
| Kvis | Tự gọi 8 tool đọc số liệu theo quyền người hỏi (`wms/ai/agent.py`, `tools.py`), lui về ảnh chụp số liệu khi model không gọi được tool (ADR-022) | RAG, đề xuất hành động (nhánh A) |
| Dữ liệu ngoài | `temp_sim` (:5101); cổng `POST /api/ingest/sensor` bản tối thiểu: chỉ ghi nhiệt độ, độ ẩm hiện tại vào `zones`; dự báo sắp vượt ngưỡng (ADR-021); quét ảnh nhận diện SKU qua `VISION_MODEL` | Bảng lịch sử `sensor_readings`, `store_sim`, `ml/` (nhánh B) |
| Database | SQLite WAL, migration 001–012, `lock()` chống ghi đè; dữ liệu mẫu ở `data/*.csv` (ADR-016) | Bảng time-series |
| Test | 213 test, gồm luật lõi (`tests/test_core.py`), agent với LLM giả, số migration liền mạch (`tests/test_migrate.py`), quy trình vận hành (`tests/test_workflows.py`); bộ chấm 20 câu bằng LLM thật (`scripts/eval_agent.py`) | Bộ chấm RAG |

Thứ tự đã chốt: **nhánh A** (Kvis agent, Phase 5–7, spec `docs/superpowers/specs/2026-11-26-kvis-agent-design.md`) làm trước, **nhánh B** (dữ liệu mô phỏng → ML, Phase 1–4) làm sau. Phần 0 và A1 của spec đã xong code; bước tiếp theo là A2 (RAG) và A3 (đề xuất).

## Summary

StockOps hiện là một **monolith Flask + SQLite + HTML/JS thuần (ES modules)**, tổ chức theo feature (mỗi chức năng 1 blueprint Python + 1 file JS), nghiệp vụ lõi (FEFO, chặn tồn âm, cảnh báo, KPI) gom gọn trong `wms/core.py`. Nền này **sạch và đúng tầm** — không có thứ gì thừa. Việc cần làm không phải là đập đi xây lại, mà là thêm 4 lớp theo đúng thứ tự: **(1) cổng nhận dữ liệu thời gian thực → (2) các web mô phỏng tạo dữ liệu → (3) model tự train học từ dữ liệu đó → (4) agent Kvis dùng tool + RAG để hỏi đáp và đề xuất hành động**.

Điểm then chốt: hiện DB chỉ có ~30 giao dịch trong 7 ngày — **không đủ để train bất kỳ model nào**. Vì vậy web mô phỏng không chỉ để "trình diễn", nó chính là **nhà máy sinh dữ liệu huấn luyện**. Thứ tự các phase bên dưới đi theo chuỗi phụ thuộc đó.

## Dimensions (đã suy ra từ code + bối cảnh)

| Dimension | Giá trị | Độ tin cậy | Căn cứ |
|---|---|---|---|
| project_moment | validate | 0.95 | prototype, chạy `python app.py`, đã có đăng nhập + 5 role |
| product_type | web (internal tool) + data/ML | 0.95 | Flask + static SPA |
| team_size | 1 | 0.9 | dự án cá nhân/môn học |
| user_scale | < 1k (thực tế < 10) | 0.9 | chạy local, demo |
| monthly_budget | free | 0.8 | sinh viên, đã thử LM Studio local |
| needs_realtime | mềm (trễ 2–5s chấp nhận được) | 0.8 | dashboard nhiệt độ, lượt khách |
| access_pattern | balanced + **time_series** | 0.85 | sensor readings, traffic theo giờ |
| has_offline | false (nhưng chạy LAN được) | 0.8 | host=0.0.0.0 |
| latency_critical | false | 0.9 | dashboard nội bộ |
| compliance | none | 0.9 | dữ liệu mô phỏng |
| ai_complexity | **agentic + rag + training** | 0.95 | yêu cầu: agent, RAG chatbot, model tự train |

## Alignment Score

Cập nhật 2026-11-26. Chi tiết và bằng chứng: `docs/review-2026-11-26.md`.

```
📊 Architecture Alignment — validate moment

  Stack hiện tại vs lý tưởng cho validate:

  ✅ Flask monolith + blueprints     — đúng tầm, dễ thêm feature
  ✅ SQLite WAL + timeout 5s         — đã bật trong db()
  ✅ Migration 001–009 (user_version) — đã có, có test
  ✅ HTML/CSS/JS ES modules + 3D lười — không build step
  ✅ guard() mặc định chặn + PERMS   — test kiểm mọi route đã khai quyền
  ✅ CHECK ở DB + transaction        — tồn âm bị chặn ở cả DB lẫn code
  ✅ LLM chỉ qua llm.py, key ở backend; requirements đã pin; debug tắt mặc định
  ✅ Khối ghi khóa từ đầu (lock)      — bấm đúp không còn giữ hàng / nhận PO 2 lần (ADR-015)
  ✅ Luật lõi có test riêng           — tests/test_core.py: FEFO, xe lạnh, điều chỉnh, gợi ý đặt
  ✅ Luật Kvis cần đã ở core.py       — zone_status, reorder, create_po, do_adjust (Phần 0)
  ⚠️  Nghiệp vụ còn ở 2 route         — nhận PO (inbound.py), xác nhận giao (shipping.py), để sau
  ❌ Chưa có bảng time-series         — zones.temp là 1 con số tĩnh (Phase 1)
  ❌ Chưa có dữ liệu lịch sử đủ train — chờ simulator (Phase 2–3)

  Alignment: ~90% — KHÔNG có complexity thừa; sẵn sàng làm A1 (agent + tool đọc)
```

## Architecture Diagram (ASCII)

```
 ┌──────────── WEB MÔ PHỎNG (tiến trình riêng) ─────────────┐     ┌──────────────────┐
 │  temp_sim  :5101   (nhiệt độ/độ ẩm 4 khu kho)            │     │ ESP32 + SHT30     │
 │  store_sim :5102   (lượt khách vào/ra, bán lẻ, đặt hàng) │     │ (thay sim sau này)│
 └───────┬───────────────────────────┬──────────────────────┘     └────────┬─────────┘
         │ POST /api/ingest/*        │ POST /api/orders (bổ sung hàng)     │ cùng contract
         ▼                           ▼                                     ▼
 ┌──────────────────────────── StockOps Flask :5000 ─────────────────────────────────┐
 │  features/ingest.py ──► sensor_readings, store_traffic, store_sales               │
 │  features/*.py (cũ) ──► core.py (FEFO, alerts, KPI)                               │
 │  features/ml.py     ──► ml/models/*.joblib  (dự báo nhu cầu, lượt khách, rủi ro t°)│
 │  features/chat.py   ──► wms/ai/agent.py                                           │
 │                           ├─ tools.py  → gọi core.py / ml / rag (chỉ ĐỌC)         │
 │                           ├─ propose_* → agent_actions (chờ người xác nhận)        │
 │                           ├─ rag.py    → doc_chunks (embedding trong SQLite)      │
 │                           └─ llm.py    → LM Studio local / 1 API cloud (.env)     │
 └───────────────────────────────┬────────────────────────────────────────────────────┘
                                 │        ▲ /api/*
                                 │        ├── static/  (HTML + JS thuần, đang dùng)
                                 │        └── web/     (Next.js + React, tùy chọn)
                                 ▼
                       wms.db (SQLite, WAL mode)
                                 ▲
     ml/train_*.py (chạy tay, offline) ──┘──► ml/models/     knowledge/*.md ─► scripts/build_index.py
```

## Architecture Diagram (Mermaid)

```mermaid
flowchart LR
  subgraph SIMS[Web mo phong - tien trinh rieng]
    TS[temp_sim port 5101]
    SS[store_sim port 5102]
  end
  ESP[ESP32 + SHT30 sau nay]
  subgraph APP[StockOps Flask port 5000]
    ING[ingest blueprint]
    CORE[core.py FEFO alerts KPI]
    MLAPI[ml blueprint]
    CHAT[chat blueprint]
    AG[agent loop]
    TOOLS[tools registry]
    RAG[rag search]
    LLM[llm client]
    ACT[agent_actions cho xac nhan]
  end
  UI[Frontend static ES modules]
  WEB[web Next.js React - tuy chon]
  DB[(wms.db SQLite WAL)]
  MODELS[(ml/models joblib)]
  KB[knowledge md]
  IDX[scripts/build_index.py]
  TRAIN[ml/train scripts]
  PROV[LM Studio local hoac 1 API cloud]

  TS -->|POST ingest sensor| ING
  SS -->|POST ingest store| ING
  SS -->|POST api orders| CORE
  ESP -.->|cung contract| ING
  UI --> CORE
  WEB -.->|chi qua api| CORE
  WEB -.-> MLAPI
  WEB -.-> CHAT
  UI --> MLAPI
  UI --> CHAT
  ING --> DB
  CORE --> DB
  CHAT --> AG
  AG --> LLM
  LLM --> PROV
  AG --> TOOLS
  TOOLS --> CORE
  TOOLS --> MLAPI
  TOOLS --> RAG
  TOOLS --> ACT
  ACT --> DB
  RAG --> DB
  MLAPI --> MODELS
  TRAIN --> DB
  TRAIN --> MODELS
  KB --> IDX
  IDX --> DB
```

## Cấu trúc thư mục mục tiêu

```
StockOps/
├── app.py
├── .env.example                 # LLM_BASE_URL, LLM_MODEL, LLM_API_KEY, INGEST_KEY, FLASK_DEBUG
├── requirements.txt             # pin version
├── wms/
│   ├── __init__.py  db.py  core.py  seed.py  csvdb.py   # csvdb: nạp / xuất database bằng CSV (ADR-016)
│   ├── migrate.py               # chạy migrations theo PRAGMA user_version
│   ├── migrations/              # đã có 001_base … 012_dock_reject; time-series (nhánh B)
│   ├── features/                # (cũ) + ingest.py, ml.py, chat.py
│   └── ai/
│       ├── llm.py               # 1 client, cấu hình bằng .env
│       ├── tools.py             # schema + hàm của từng tool
│       ├── agent.py             # vòng lặp: LLM → tool → LLM (tối đa 5 bước)
│       ├── rag.py               # chunk, embed, search
│       └── prompts.py           # system prompt (prompt là code, có version)
├── static/                      # giao diện hiện tại (JS thuần)
├── web/                         # (tùy chọn, chưa tạo) Next.js + React, chỉ gọi /api/*
│   ├── app/<feature>/page.tsx
│   ├── lib/api.ts               # 1 hàm gọi API dùng chung
│   └── next.config.ts           # dev: proxy /api -> :5000; build: xuất file tĩnh
├── ml/
│   ├── features.py              # DÙNG CHUNG cho train và predict
│   ├── train_demand.py  train_traffic.py  temp_risk.py  evaluate.py
│   └── models/                  # *.joblib + registry.json (gitignore file .joblib)
├── sims/
│   ├── common/clock.py          # đồng hồ mô phỏng: live (x1..x3600) và backfill
│   ├── common/client.py         # gửi dữ liệu lên /api/ingest/*
│   ├── temp_sim/  (app.py + static/)
│   └── store_sim/ (app.py + static/)
├── knowledge/                   # tài liệu cho RAG (SOP, quy định, hướng dẫn)
├── scripts/  backfill.py  build_index.py  run_all.py
├── tests/
└── docs/architecture.md
```

## Dùng Ngay

### Flask + SQLite + HTML/JS thuần (giữ nguyên)
- **Role:** backend nghiệp vụ, API, phục vụ giao diện; nguồn sự thật duy nhất (single source of truth) cho tồn kho.
- **Why now:** team_size=1, user < 10, budget free — đang chạy tốt, bạn đã hiểu nó. Viết lại sang FastAPI/React/Postgres = vài tuần không thêm chức năng nào.
- **When to replace:** xem "Thêm Sau" (PostgreSQL, SSE).

### SQLite ở chế độ WAL + busy_timeout
- **Role:** cho phép simulator ghi liên tục trong khi web vẫn đọc. *WAL (Write-Ahead Logging): ghi vào file nhật ký trước, người đọc không bị chặn bởi người ghi.*
- **Why now:** access_pattern có time_series + 2 tiến trình simulator ghi đồng thời → chế độ `delete` hiện tại sẽ gây lỗi `database is locked`.
- **When to replace:** khi `sensor_readings` > 5 triệu dòng hoặc lỗi lock vẫn > 1 lần/ngày sau khi bật WAL.

### Migration tự viết (PRAGMA user_version + file .sql)
- **Role:** thay đổi cấu trúc DB có đánh số, không phải xóa `wms.db` mỗi lần thêm bảng.
- **Why now:** sắp thêm ~8 bảng; DB đã lệch khỏi code (bảng `icons` mồ côi). Alembic quá nặng cho SQLite + raw SQL.
- **When to replace:** khi chuyển sang PostgreSQL + SQLAlchemy → dùng Alembic.

### Ingest API (`/api/ingest/sensor`, `/api/ingest/store`)
- **Role:** cửa ngõ duy nhất để dữ liệu "thế giới bên ngoài" (simulator, sau này ESP32/POS thật) vào hệ thống. Có header `X-Ingest-Key` lấy từ `.env`.
- **Why now:** đúng yêu cầu "chuyển đổi giữa dữ liệu mô phỏng và dữ liệu thực" — đổi nguồn mà không sửa StockOps. ESP32 + SHT30 bạn đã từng làm có thể POST thẳng vào đây.
- **When to replace:** thêm MQTT khi có ≥ 3 thiết bị thật (xem "Thêm Sau").

### Web mô phỏng = các Flask app nhỏ, mỗi app 1 cổng
- **temp_sim (:5101):** nhiệt độ 4 khu theo mô hình làm lạnh Newton (nhiệt độ tiến dần về setpoint), dao động theo ngày/đêm, sự kiện "mở cửa kho" (tăng vọt rồi hồi), nút "hỏng máy nén" (trôi dần lên). Thanh trượt: nhiệt độ môi trường, tốc độ x1/x60/x3600.
- **store_sim (:5102):** các cửa hàng (chính là khách hàng đang có trong `sos`: Siêu thị An Phú, Tạp hóa Minh Tâm…). Lượt khách/giờ = nền × hệ số giờ × hệ số thứ × lễ/Tết × mưa × nhiễu Poisson. Khách mua → giảm tồn kệ cửa hàng → dưới ngưỡng thì tạo đơn bổ sung (SO) gửi lên StockOps qua `/api/orders` có sẵn.
- **Hai chế độ đồng hồ:** `live` (chạy theo thời gian thực × tốc độ, có tạo SO thật) và `backfill` (sinh ngay 180 ngày lịch sử, **chỉ ghi traffic/sales/readings, không bao giờ đụng tới batches/sos**).
- **Why now:** đây là nguồn dữ liệu train duy nhất bạn có. Tách tiến trình (thay vì trang trong StockOps) để ranh giới "hệ thống bên ngoài ↔ WMS" là thật — giống hệt khi thay bằng thiết bị thật.
- **When to replace:** khi có dữ liệu thật ≥ 90 ngày cho 1 nguồn → tắt sim tương ứng.

### scikit-learn (HistGradientBoostingRegressor) + pandas + joblib
- **Role:** model tự train: (1) nhu cầu theo SKU/ngày, (2) lượt khách theo cửa hàng/giờ (`loss="poisson"` vì là số đếm), (3) rủi ro nhiệt độ.
- **Why now:** dữ liệu cỡ ~10 SKU × 180–365 ngày → cây quyết định + đặc trưng trễ (lag) thắng deep learning ở kích thước này; chạy CPU, không cần GPU. HGB của sklearn là cùng họ thuật toán với LightGBM, không phải cài thêm.
- **Bắt buộc:** so với baseline "cùng thứ tuần trước" (seasonal naive). Model không thắng baseline trên tập test theo thời gian (28 ngày cuối) → **không đưa vào dùng**.
- **When to replace:** LightGBM khi dữ liệu > 1 triệu dòng hoặc > 50 đặc trưng.

### Rủi ro nhiệt độ: luật + ngoại suy xu hướng (chưa cần ML)
- **Role:** "Kho mát đang tăng 0.2°C/phút, dự kiến vượt 8°C sau ~12 phút" = hồi quy tuyến tính trên 30 phút gần nhất + z-score trượt để phát hiện bất thường.
- **Why now:** đơn giản, giải thích được, hữu ích ngay. Isolation Forest để sau.
- **Đang có (2026-11-29, ADR-021):** dùng tốc độ °C/phút cảm biến gửi kèm; StockOps tự tính số phút tới ngưỡng `tmin/tmax` (`core.soon`) và báo "sắp vượt" khi ≤ 15 phút. Hồi quy trên lịch sử phía máy chủ làm khi có bảng `sensor_readings`.

### Agent "Kvis": 1 LLM + tool calling, tự viết vòng lặp (~100 dòng)
- **Role:** "AI tổng quản". Các "AI con" (dự báo, cảnh báo, tồn kho, tài liệu) là **tool** — hàm Python xác định, không phải LLM riêng.
- **Tool chỉ đọc:** `get_stock`, `get_alerts`, `get_kpis`, `get_zone_status`, `forecast_demand`, `forecast_traffic`, `temp_risk`, `search_docs`.
- **Tool đề xuất:** `propose_po`, `propose_adjust` → ghi vào bảng `agent_actions` (trạng thái `proposed`); giao diện hiện thẻ "Xác nhận / Từ chối"; bấm xác nhận mới gọi API nghiệp vụ có sẵn.
- **Why now:** ai_complexity=agentic nhưng team=1 → 1 agent là đủ; đúng quy tắc dự án "AI không tự ý thay đổi tồn kho".
- **When to replace:** xem multi-agent ở "Thêm Sau".

### LLM client: `requests` → endpoint chuẩn OpenAI, cấu hình bằng `.env` (mặc định OpenRouter)
- **Role:** `wms/ai/llm.py` gửi POST tới `{LLM_BASE_URL}/chat/completions`. Mặc định là OpenRouter (`https://openrouter.ai/api/v1`, model `:free`); đổi sang LM Studio (`http://localhost:1234/v1`) chỉ cần sửa `.env`. Chỉ **1 provider đang bật** tại một thời điểm.
- **Why now:** budget=free, bạn đã có LM Studio. Lưu ý: model local < 7B gọi tool rất kém; nên dùng model instruct có hỗ trợ tool calling cỡ 7B+ (nếu GPU đủ VRAM) hoặc API cloud khi demo.

### RAG: sentence-transformers (local) + embedding lưu trong SQLite + numpy
- **Role:** trả lời câu hỏi về **tài liệu** (SOP bảo quản lạnh, quy trình FEFO/nhận hàng, định nghĩa KPI, hướng dẫn dùng web) kèm nguồn trích dẫn. Model embedding đa ngôn ngữ chạy CPU (vd `intfloat/multilingual-e5-small`).
- **Why now:** corpus < 1.000 đoạn → tìm cosine bằng numpy trên toàn bộ mất < 1ms; không cần vector DB.
- **Lưu ý quan trọng:** RAG **không huấn luyện** model — nó tìm đoạn tài liệu liên quan rồi đưa vào prompt. Câu hỏi về **số liệu sống** ("SKU-003 còn bao nhiêu?") phải đi qua tool đọc DB, **không** qua RAG.

### Realtime bằng polling 3–5 giây (nhiệt độ sống 1 giây, ADR-024)
- **Role:** dashboard và trang giám sát tự gọi lại API định kỳ. Riêng ô nhiệt độ kho ở thanh bên hỏi `/api/climate` mỗi 1 giây (chủ dự án chốt 2026-11-29).
- **Why now:** trễ vài giây chấp nhận được, < 10 người xem, không cần thêm hạ tầng.

### React + Next.js trong `web/` (được phép, dùng theo từng trang)
- **Role:** giao diện cho các trang phức tạp. Flask vẫn là backend duy nhất; `web/` chỉ gọi `/api/*`.
- **Why now:** chủ dự án quyết định mở (2026-11-25), xem ADR-011. product_type=web: một số trang sắp tới (giám sát nhiệt độ, dự báo, thẻ xác nhận của Kvis) có nhiều trạng thái hơn trang hiện tại.
- **Ràng buộc:** team_size=1 nên chỉ 1 bộ công cụ React (Next.js, đã gồm React); mỗi trang chỉ nằm ở 1 nơi; monthly_budget=free nên build ra file tĩnh cho Flask phục vụ, không thêm server.
- **When to replace:** nếu sau 2 trang mà thời gian làm mỗi trang không ngắn hơn bản JS thuần thì dừng, giữ `static/`.

## Thêm Sau

- **Server Node riêng cho Next.js (SSR)** — thêm khi có trang công khai cần SEO hoặc tải lần đầu > 3 giây trên 4G với bản tĩnh. Không phải bây giờ vì đây là công cụ nội bộ, < 10 người dùng. Effort: trung bình.
- **Chuyển hẳn mọi trang sang `web/`** — thêm khi ≥ 5 trên 9 màn hình đã nằm ở `web/`. Không phải bây giờ vì 9 màn hình JS thuần đang chạy tốt. Effort: trung bình.

- **Server-Sent Events (SSE)** — thêm khi cần cập nhật < 2 giây hoặc > 10 tab dashboard mở cùng lúc. Không phải bây giờ vì polling đủ và dễ debug. Effort: thấp.
- **PostgreSQL (+ pgvector)** — thêm khi `sensor_readings` > 5 triệu dòng, hoặc lỗi `database is locked` > 1 lần/ngày sau WAL, hoặc > 30 người dùng đồng thời, hoặc cần chạy nhiều máy chủ app. Không phải bây giờ vì SQLite đang đủ và không cần cài server DB: kho 2–10 người chỉ tạo vài request/giây, WAL + `lock()` xếp hàng lệnh ghi là đủ (ADR-017). Effort: trung bình (đã có migrations nên dễ hơn).
- **MQTT (Mosquitto)** — thêm khi có ≥ 3 thiết bị ESP32 thật hoặc cần gửi lệnh ngược xuống thiết bị. Không phải bây giờ vì HTTP POST đủ cho 2 simulator. Effort: trung bình.
- **APScheduler (train lại định kỳ / bản tin sáng)** — thêm khi bạn train lại bằng tay > 1 lần/tuần. Effort: thấp.
- **sqlite-vec** — thêm khi số đoạn tài liệu > 20.000 hoặc tìm kiếm > 200ms. Effort: thấp.
- **Reranker / tìm kiếm lai (từ khóa + vector)** — thêm khi bộ đánh giá RAG có tỉ lệ "đúng tài liệu nằm trong top-5" < 80% (thường do mã SKU, số lô). Effort: thấp.
- **Isolation Forest cho bất thường nhiệt độ** — thêm khi luật + z-score báo sai > 20% trên log sự cố đã gán nhãn. Effort: thấp.
- **Multi-agent (nhiều LLM chia vai)** — thêm khi agent có > 15 tool và bộ đánh giá cho thấy chọn sai tool > 20%. Effort: trung bình.
- **Đăng nhập + phân quyền** — **bắt buộc trước khi deploy ra Internet** (chat endpoint tiêu tiền API và đọc được toàn bộ kho). Effort: trung bình.
- **Docker** — thêm khi deploy lên VPS/server. Effort: thấp.

## Không Dùng Lúc Này

- **LangChain / LlamaIndex / CrewAI / AutoGen** — vòng lặp agent chỉ ~100 dòng; framework che đi đúng phần bạn cần học và debug. Reconsider when: > 3 agent cần chuyển giao nhau. Thay bằng: `wms/ai/agent.py` tự viết.
- **Vector DB riêng (Chroma, Qdrant, Pinecone)** — corpus < 1.000 đoạn. Reconsider when: > 100.000 đoạn. Thay bằng: bảng `doc_chunks` + numpy.
- **Fine-tune LLM** — không có dữ liệu hỏi-đáp gán nhãn; tool + RAG giải quyết được 95% nhu cầu. Reconsider when: có ≥ 1.000 cặp hỏi-đáp chuẩn và prompt đã hết cách cải thiện. Thay bằng: chỉnh system prompt + mô tả tool.
- **LSTM / Transformer / TFT cho dự báo** — vài trăm điểm dữ liệu/SKU, deep learning sẽ thua cây + lag và tốn GPU. Reconsider when: > 2 năm dữ liệu cho > 500 chuỗi. Thay bằng: HistGradientBoosting.
- **Kafka / Redis / Celery / RabbitMQ** — 2 nguồn dữ liệu, 1 nơi nhận. Reconsider when: > 100.000 sự kiện/ngày từ thiết bị thật. Thay bằng: HTTP POST + SQLite.
- **Text-to-SQL tự do (LLM tự viết SQL)** — model local hay viết sai số liệu, khó kiểm soát. Reconsider when: số tool cố định không đủ trả lời > 30% câu hỏi thực tế; khi đó dùng kết nối read-only. Thay bằng: tool có tham số rõ ràng.
- **Viết lại toàn bộ sang FastAPI + React + PostgreSQL (theo brief ban đầu)** — viết lại mất hàng tuần, không thêm chức năng. React/Next.js đã được phép dùng theo từng trang (ADR-011); phần backend vẫn giữ nguyên. Reconsider when: cần streaming bất đồng bộ cho nhiều người hoặc có > 1 dev frontend.
- **Vite, CRA, Vue, Svelte, Angular** — team 1 người không nên nuôi 2 bộ công cụ frontend cùng lúc với JS thuần. Reconsider when: bỏ Next.js. Thay bằng: Next.js trong `web/`.
- **Redux / thư viện quản lý state lớn** — trang hiện tại chỉ đọc API rồi vẽ. Reconsider when: > 3 trang trong `web/` phải chia sẻ cùng một state. Thay bằng: state của React.

## Architecture Decision Records

### ADR-001: Giữ Flask + SQLite + JS thuần
- **Choice:** mở rộng codebase hiện tại thay vì chuyển sang stack trong brief (FastAPI/React/Postgres).
- **Why:** team=1, đang chạy, nghiệp vụ lõi đã đúng; mọi tính năng AI đều làm được trên Flask.
- **Tradeoff:** không có async native, không có type schema tự động như Pydantic.
- **Revisit when:** điều kiện ở mục PostgreSQL / SSE trong "Thêm Sau".

### ADR-002: Simulator là tiến trình riêng, chỉ nói chuyện qua HTTP
- **Choice:** `sims/*` là Flask app độc lập, gửi dữ liệu qua `/api/ingest/*` và `/api/orders`; **không bao giờ ghi thẳng vào wms.db**.
- **Why:** giữ ranh giới hệ thống ngoài ↔ WMS; thay sim bằng ESP32/POS thật mà không sửa StockOps.
- **Tradeoff:** phải chạy 3 tiến trình → có `scripts/run_all.py`.
- **Revisit when:** không.

### ADR-003: 1 agent LLM + các "chuyên gia" là tool xác định
- **Choice:** chỉ 1 LLM; dự báo/cảnh báo/tồn kho/tài liệu là hàm Python.
- **Why:** rẻ, dễ debug, số liệu luôn đúng (lấy từ core.py), hợp với model local.
- **Tradeoff:** agent không "tự suy nghĩ" ngoài những tool có sẵn.
- **Revisit when:** > 15 tool và chọn sai tool > 20% trên bộ đánh giá.

### ADR-004: RAG chỉ cho tài liệu; số liệu sống đi qua tool
- **Choice:** `search_docs` cho văn bản; `get_*`/`forecast_*` cho dữ liệu.
- **Why:** nhúng số tồn kho vào vector sẽ cũ ngay sau giao dịch tiếp theo.
- **Tradeoff:** phải viết mô tả tool rõ để LLM chọn đúng đường.
- **Revisit when:** không.

### ADR-005: Agent chỉ được ĐỀ XUẤT ghi dữ liệu
- **Choice:** mọi hành động ghi đi qua bảng `agent_actions` → người bấm xác nhận → API nghiệp vụ có sẵn chạy (vẫn qua `core.run()` và transaction).
- **Why:** quy tắc dự án; LLM có thể hiểu sai số lượng/SKU.
- **Tradeoff:** thêm 1 bước bấm.
- **Revisit when:** không (với tồn kho).

### ADR-006: Train offline bằng script, phục vụ bằng joblib
- **Choice:** `ml/train_*.py` đọc DB → lưu `ml/models/*.joblib` + `registry.json` (metric, ngày train); Flask chỉ load và predict. Đặc trưng tính ở `ml/features.py` dùng chung cho train và predict.
- **Why:** tránh lệch train/serve; không cần MLflow cho ≤ 3 model.
- **Tradeoff:** train lại bằng tay.
- **Revisit when:** > 5 model hoặc train lại > 1 lần/tuần.

### ADR-007: Migration bằng PRAGMA user_version + file .sql
- **Choice:** `wms/migrate.py` chạy các file `wms/migrations/NNN_*.sql` có số > user_version, trong 1 transaction mỗi file.
- **Why:** nhẹ, hợp raw SQL; giữ được dữ liệu khi thêm bảng.
- **Tradeoff:** tự viết lệnh ALTER bằng tay.
- **Revisit when:** chuyển PostgreSQL → Alembic.

### ADR-008: Embedding chạy local, lưu trong SQLite
- **Choice:** sentence-transformers đa ngôn ngữ, vector float32 lưu BLOB trong `doc_chunks`.
- **Why:** miễn phí, không gửi tài liệu ra ngoài, đủ nhanh cho < 20k đoạn.
- **Tradeoff:** tải model ~0.5 GB lần đầu; lần đầu load chậm vài giây.
- **Revisit when:** điều kiện sqlite-vec / pgvector.

### ADR-010: Gọi LLM bằng `requests` thay vì thư viện `openai`
- **Choice:** dùng `requests` gọi thẳng REST `/chat/completions` qua OpenRouter.
- **Why:** ít phụ thuộc, thấy rõ từng request (dễ học và debug), JSON gọi tool ở Phase 5 vẫn y hệt; tránh phụ thuộc vào thay đổi API giữa các phiên bản lớn của SDK.
- **Tradeoff:** tự xử lý streaming/retry nếu cần.
- **Revisit when:** cần streaming từng chữ (SSE) cho chat.

### ADR-009: Dữ liệu mô phỏng phải có "quy luật ẩn" + nhiễu
- **Choice:** simulator sinh dữ liệu từ quy luật (giờ cao điểm, cuối tuần, Tết, mưa, khuyến mãi) + nhiễu ngẫu nhiên; tham số quy luật **không** được đưa trực tiếp làm đặc trưng.
- **Why:** để model thực sự phải học, và để đánh giá có ý nghĩa.
- **Tradeoff:** model chỉ chứng minh được **pipeline đúng**, không chứng minh độ chính xác ngoài đời thật — phải nói rõ điều này khi báo cáo.
- **Revisit when:** có dữ liệu thật.

### ADR-011: Cho phép React + Next.js ở frontend, trong `web/`
- **Choice:** nới ADR-001 ở phần frontend: được dùng React + Next.js trong `web/`, sống chung với `static/`. Phần backend của ADR-001 (Flask + SQLite) giữ nguyên.
- **Why:** quyết định của chủ dự án. Ranh giới là HTTP `/api/*`, nên nghiệp vụ tồn kho, transaction và quy tắc AI không bị ảnh hưởng.
- **Tradeoff:** thêm Node.js, npm và bước build; có 2 kiểu frontend cùng lúc; dev phải chạy 2 tiến trình (:3000 và :5000). Bản dùng thật vẫn chỉ cần Flask vì `web/` được xuất ra file tĩnh.
- **Revisit when:** ≥ 5 trên 9 màn hình nằm ở `web/` (chuyển nốt), hoặc sau 2 trang mà không nhanh hơn JS thuần (dừng).

### ADR-012: Kho 3D mặt bằng chữ U bằng Three.js trong `static/`
- **Choice:** mặt bằng chữ U với kệ thật theo khu. Migration `003_racks.sql` thêm `racks, bays, levels` vào `zones`, tổng 204 ô (DRY 4×6×4=96, COS 3×5×4=60, CHL 2×4×3=24, FRZ 2×4×3=24), thay `BINS = 12` cũ. `/api/layout` trả `bins` (số ô) và `items` (lô đang có hàng) theo khu, cùng `flow` lọc theo quyền (đơn nhập, đơn chờ lấy/đã lấy/đang xuất, đội xe, hàng cách ly). Kệ và hàng vẽ bằng `InstancedMesh`. Three.js 0.180.0 qua import map (CDN), gói trong `static/js/wh3d.js`, chỉ tải khi mở chế độ 3D; không tải được thì về sơ đồ 2D.
- **Why:** bố cục khớp mặt bằng kho thật; số ô lấy từ database nên không còn quy ước tạm; không cần bước build; sau này nạp được mô hình GLB bằng cách thay khối InstancedMesh của kệ và hàng trong `mount()` (`static/js/wh3d.js`).
- **Tradeoff:** cần mạng ở lần tải đầu. 1 lô = 1 ô, ô không có sức chứa riêng nên màu mức đầy chỉ tính theo khu. Xe được gán vào cửa N1–N4/X1–X4 theo thứ tự hiển thị, không lưu trong database; số cửa chỉ là minh họa.
- **Revisit when:** cần quản lý theo pallet, lưu sức chứa hoặc số cửa thật (thêm migration); hoặc phải chạy không có Internet (tải Three.js về `static/vendor/`).

### ADR-013: 5 role cố định, quyền khai báo trong `wms/roles.py`
- **Choice:** bảng `users` (mỗi người 1 role: admin, inbound, storage, picking, shipping); quyền khai báo trong code, không lưu database. Chi tiết: `docs/roles.md`.
- **Why:** 5 role theo sơ đồ của chủ dự án; < 10 người dùng, quyền ít đổi; để trong code thì test được rằng API nào cũng đã khai báo quyền.
- **Tradeoff:** đổi quyền phải sửa code; một người không giữ được 2 role.
- **Revisit when:** cần một người giữ nhiều role, hoặc đổi quyền > 1 lần/tháng.

### ADR-014: Đăng nhập bằng cookie phiên có chữ ký của Flask
- **Choice:** tài khoản + mật khẩu băm (scrypt của werkzeug), phiên 8 giờ trong cookie HttpOnly, SameSite=Lax; chặn quyền tập trung ở `guard()`, mặc định là chặn. Sai 5 lần thì khóa tạm 5 phút.
- **Why:** không thêm thư viện hay bảng phiên; khóa tài khoản, đổi role, đổi mật khẩu có hiệu lực ngay vì đọc lại DB mỗi request.
- **Tradeoff:** bộ đếm sai mật khẩu nằm trong bộ nhớ (mất khi chạy lại, mỗi worker gunicorn đếm riêng). Yêu cầu ghi có `Origin` khác host bị chặn.
- **Revisit when:** làm `sims/` (store_sim gọi `/api/orders` sẽ bị 401, cần khóa riêng như `X-Ingest-Key`); chạy `web/` ở :3000 (cần cho phép Origin đó); deploy Internet (bật `COOKIE_SECURE=1`, tắt `debug`).

### ADR-015: Khối ghi khóa database ngay từ đầu (`BEGIN IMMEDIATE`)
- **Choice:** `lock(con)` trong `wms/db.py` chạy `BEGIN IMMEDIATE`; `core.run()` và mọi khối `with con:` có ghi gọi nó trước khi đọc để kiểm tra. `run()` bắt thêm `sqlite3.IntegrityError` và trả 409. Migration `004` đặt `UNIQUE` cho `po_no`, `so_no`. Frontend bỏ qua lần bấm thứ hai khi đang gửi.
- **Why:** Python `sqlite3` chỉ mở transaction ở lệnh ghi đầu tiên, nên 2 request cùng đọc trạng thái cũ. Đã chạy thử: soạn 2 lần cùng lúc 1 đơn 10 thùng thì giữ 20 thùng (`tests/test_race.py`). Simulator ở Phase 2–3 ghi liên tục sẽ làm việc này xảy ra thường xuyên.
- **Tradeoff:** các lệnh ghi phải xếp hàng (mỗi lệnh vài ms, `timeout=5` giây); quên gọi `lock()` ở khối ghi mới thì lỗi quay lại (đã ghi vào Agent Rules).
- **Revisit when:** chuyển PostgreSQL (dùng `SELECT ... FOR UPDATE` hoặc mức cô lập của Postgres).

### ADR-016: Dữ liệu mẫu nằm trong file CSV, database vẫn là SQLite
- **Choice:** mỗi bảng 1 file `data/<bảng>.csv`. `python database.py reset` dựng lại `wms.db` từ các file này (`wms/csvdb.load`), `python database.py export` xuất ngược ra CSV (`csvdb.dump`, không xuất `pw_hash`). App vẫn chỉ đọc ghi SQLite. CSV dùng `sku` thay cho `product_id`, chỉ `batches`/`sos` giữ `id`; mọi ngày được dời theo `data/ngay_goc.txt` để demo luôn mới; sổ `txs` lệch tồn thì tự ghi 1 dòng cân sổ. Danh mục 35 SKU FMCG lấy từ `StockOps_DanhMuc_FMCG-v2.xlsx`, migration `009_fmcg.sql` thêm cột mã vạch, quy cách, kích thước, nhiệt độ, hạn dùng, ngưỡng FEFO, QC, ABC.
- **Why:** chủ dự án chưa quen SQL, cần xem và sửa dữ liệu bằng Excel. Đọc ghi thẳng CSV khi chạy sẽ mất transaction, `lock()`, `CHECK` và khóa ngoại (ADR-015), nên CSV chỉ là nguồn nạp và bản xem.
- **Tradeoff:** sửa CSV xong phải `reset` (mất dữ liệu đang chạy, có sao lưu); lịch sử mẫu sinh 1 lần bằng script ngoài repo, muốn bộ mới thì thao tác trên web rồi `export data`. "Kho thường" và "Kho khô" trong Excel gộp vào khu DRY (khác nhau ở `tmin`/`tmax` của sản phẩm). Ngưỡng cận date vẫn là `NEAR = 30` chung, chưa dùng cột `fefo` của từng SKU.
- **Revisit when:** cần sửa dữ liệu khi server đang chạy mà không reset (làm trang nhập CSV qua web), hoặc dùng `fefo`/`tmin`/`tmax` trong cảnh báo.

### ADR-017: Chạy cho 2–10 máy trong LAN bằng waitress, vẫn SQLite
- **Choice:** `server.py` (waitress, 1 tiến trình, 16 luồng, `0.0.0.0:5000`) trên 1 máy Windows luôn bật; `server.bat` + Task Scheduler để tự chạy; sao lưu hằng ngày bằng `database.py backup`. Linux dùng `gunicorn -w 1 --threads 16`. Không Docker, không Nginx, không HTTPS, không mở ra Internet.
- **Why:** server thử nghiệm của Flask không dành cho nhiều người; gunicorn không chạy trên Windows. 1 tiến trình nhiều luồng đủ cho vài request/giây; 16 luồng vì mỗi câu hỏi Kvis giữ 1 luồng tới 60 giây. Ngưỡng PostgreSQL "> 5 người" cũ là số đoán, đổi sang ngưỡng đo được (lỗi lock).
- **Tradeoff:** HTTP thường trong LAN (mật khẩu không mã hóa trên Wi-Fi); máy chủ hỏng thì dừng cả kho tới khi khôi phục từ bản sao lưu. Migration có `GUARD` để nhiều worker khởi động cùng lúc không chạy trùng file.
- **Revisit when:** cần truy cập từ ngoài kho (khi đó: HTTPS + `COOKIE_SECURE=1`, xem "Thêm Sau"), hoặc lỗi `database is locked` > 1 lần/ngày.

### ADR-018: Truy cập từ xa qua Cloudflare Tunnel
- **Choice:** `cloudflared` chạy dịch vụ Windows trên máy chủ, trỏ `localhost:5000`; người ở xa vào `https://<tên miền>`. App tin `CF-Connecting-IP` chỉ khi request đến từ 127.0.0.1 (`auth.client_ip()`), bật cookie `Secure` cho request qua tunnel (`auth.Session`), nhận `Origin` khớp `APP_URL`. Khuyến nghị thêm Cloudflare Access (email OTP) phía trước.
- **Why:** không mở port router, có HTTPS miễn phí, người dùng không cài gì; khoảng 5 người cùng lúc vẫn nằm trong sức của waitress + SQLite (ADR-017). Không có `client_ip()` thì qua tunnel mọi người đều là 127.0.0.1, 20 lần gõ sai là khóa cả hệ thống.
- **Tradeoff:** trang đăng nhập lộ ra Internet (nếu không bật Access); phụ thuộc Cloudflare; ai đăng nhập được trên chính máy chủ thì giả được IP trong bộ đếm sai mật khẩu. Kvis tốn tiền API theo số người dùng.
- **Revisit when:** > 30 người dùng hoặc cần chạy nhiều máy chủ (khi đó VPS + PostgreSQL, xem "Thêm Sau"); hoặc bỏ Cloudflare (khi đó cần reverse proxy có HTTPS, đổi cách lấy IP thật).

### ADR-019: Bản chạy thật tách khỏi thư mục dev, cập nhật bằng `capnhat.ps1`
- **Choice:** bản chạy thật là 1 git clone riêng ở `E:\StockOps-live` (nhánh `main`, `.venv`, `.env`, `wms.db` riêng, file đánh dấu `.live`), task *StockOps server* chạy `server.py --log` bằng tài khoản người dùng (S4U, tự bật khi khởi động máy). Thư mục dev chạy cổng 5001. Cập nhật: commit vào `main` → `capnhat.bat` (fetch, `--ff-only`, pip, test, backup, `schtasks /End` + `/Run`, kiểm tra `/api/me`, lỗi thì `reset --hard` về commit cũ).
- **Why:** chạy thẳng từ thư mục dev thì sửa dở, đổi nhánh hay chạy thử đều đổ lên người dùng thật và database thật. Task chạy bằng tài khoản người dùng (không phải SYSTEM) và được cấp quyền trên task, nên cập nhật không cần Admin.
- **Tradeoff:** lùi code không lùi migration (phải khôi phục từ bản sao lưu); clone lấy code từ thư mục dev nên xóa thư mục dev thì `capnhat` hết chạy (đổi `origin` sang GitHub là xong).
- **Revisit when:** có người thứ 2 cùng cập nhật bản chạy thật, hoặc chuyển sang VPS (khi đó cân nhắc Docker, xem "Thêm Sau").

### ADR-020: Cổng ingest kiểm khóa trong `guard()`, chưa đặt khóa thì tắt; bản đầu chỉ ghi vào `zones`
- **Choice:** `roles.KEYED` liệt kê API cho máy gửi dữ liệu; `guard()` so header `X-Ingest-Key` với `INGEST_KEY` (`hmac.compare_digest`), không dùng phiên đăng nhập. `INGEST_KEY` trống thì trả 403 (không dùng 5xx: `tests/test_json.py` coi 5xx là máy chủ lỗi). `POST /api/ingest/sensor` gọi `core.set_climate()` trong `core.run()`: lấy bản ghi cuối của mỗi khu, ghi `zones.temp/hum`; 1 bản ghi sai thì cả lô bị từ chối; dữ liệu `backfill` bị từ chối.
- **Why:** bản chạy thật mở ra Internet (ADR-018) và `.env` mặc định của simulator trỏ vào `localhost:5000`; "khóa trống thì cho qua" sẽ để bất kỳ ai ghi nhiệt độ giả. Kiểm ở `guard()` giữ đúng quy tắc "mọi chốt chặn nằm một chỗ", và `store_sim` gọi `/api/orders` bằng khóa sau này dùng lại được (ADR-014). Chỉ ghi `zones` nên không cần migration, tránh tranh số `010` với nhánh `kvis-a1` chưa gộp; luồng cảnh báo có sẵn (`get_alerts`, `/api/alerts`, thông báo nổi) chạy ngay.
- **Tradeoff:** chưa có lịch sử để vẽ biểu đồ hay train ML; giờ trong `ts` của simulator (chạy x60) chưa dùng tới; 1 khóa chung cho mọi nguồn.
- **Revisit when:** gộp xong `kvis-a1` (thêm migration cho `sensor_readings` bằng số kế tiếp còn trống, nhận cả backfill), hoặc có ≥ 2 nguồn cần khóa riêng.

### ADR-021: Dự báo sớm nhiệt độ bằng tốc độ cảm biến gửi, giữ trong bộ nhớ
- **Choice:** ingest nhận thêm `rate_c_per_min` (tùy chọn); `core.TREND` giữ tốc độ + lúc nhận của lần gửi gần nhất mỗi khu. `core.soon()` tính số phút tới ngưỡng bằng `tmin/tmax` của StockOps (không dùng ETA cảm biến tự tính); khu còn trong ngưỡng mà ≤ 15 phút nữa sẽ ra khỏi ngưỡng thì `get_alerts()` thêm cảnh báo `soon:<khu>` mức cao (nổi màu vàng). Tốc độ < 0,02°C/phút coi như đứng yên; quá 60 giây không nhận số mới thì bỏ dự báo. Giao diện hỏi `/api/alerts` mỗi 3 giây; cảnh báo phải mất quá 60 giây rồi quay lại mới nổi lại.
- **Why:** chủ dự án cần biết trước khi hàng lạnh bị hỏng, không đợi vượt ngưỡng. temp_sim đã tự tính tốc độ mỗi giây (hồi quy trên 10 phút mô phỏng gần nhất; bản đầu dùng 30 điểm, ở x60 là 30 phút nên khi vừa hỏng máy nén chỉ báo khoảng 1/3 tốc độ thật và cảnh báo đến muộn); bảng lịch sử để máy chủ tự hồi quy phải chờ migration mới (sau `kvis-a1`). Khoảng đệm 60 giây tránh nổi liên tục khi số dao động quanh mốc.
- **Tradeoff:** mất dự báo khi khởi động lại (có lại sau 1 giây nếu cảm biến còn gửi); mỗi tiến trình giữ bản riêng (đúng với waitress 1 tiến trình, ADR-017; gunicorn nhiều worker sẽ lệch nhau); cảm biến không tự tính tốc độ (ESP32 đơn giản) thì không có dự báo; "phút" là phút theo đồng hồ cảm biến (simulator x60 thì nhanh gấp 60 lần ngoài đời).
- **Revisit when:** có bảng `sensor_readings` (máy chủ tự tính tốc độ từ lịch sử, bỏ `TREND`), hoặc chạy nhiều tiến trình app.

### ADR-022: Tool của Kvis lọc theo quyền role của người hỏi
- **Choice:** mỗi tool trong `wms/ai/tools.py` khai 1 quyền của `PERMS`. `specs(role)` chỉ đưa cho LLM các tool role đó có quyền; `call()` kiểm lại quyền lần nữa (LLM có thể bịa tên tool) và trả `{"error": "Không có quyền: ..."}`. Lời dặn hệ thống liệt kê các nhóm dữ liệu role đó không được xem, để Kvis trả lời "không có quyền" thay vì "không tra được". Sau này nút xác nhận đề xuất (A3) dùng quyền của người bấm.
- **Why:** nếu không, Kvis thành đường vòng qua phân quyền: role `picking` không có `po.view` vẫn hỏi chat ra danh sách PO. Kiểm ở backend theo đúng `PERMS` nên khớp với những gì trang web cho xem.
- **Tradeoff:** Kvis không trả lời được câu cần dữ liệu ngoài quyền dù chỉ để tính tổng; mỗi tool mới phải chọn đúng quyền (test `test_specs_theo_role` kiểm).
- **Revisit when:** cần quyền theo từng dòng dữ liệu (vd mỗi người chỉ xem kho của mình) thay vì theo loại dữ liệu.

### ADR-023: Quy trình vận hành 3 nhóm (PR #1) gộp theo luật lõi của main
- **Choice:** nhận PR #1 (Nsm-spp, `feat/ops-workflows`) nhưng viết lại phần ghi dữ liệu theo nếp của main: luật đổi tồn/lô/đơn nằm trong `core.py` (`do_receive` có kiểm nhiệt độ + cách ly QC + biên bản trả 1 phần, `do_reject_po`, `set_quality`, `start_transfer`/`end_transfer`, `open_count`/`approve_count`, `create_po`/`create_so` có ASN, kênh khách); bước lập kế hoạch (ASN, Dock, thẻ cổng, ghép chuyến, quét mã) ở file feature nhưng đều chạy qua `core.run()` có `lock()`. Thuật toán gợi ý (`wms/storage_ai.py`, `wms/outbound_ai.py`) chỉ đọc, trừ ghép chuyến/xếp Dock. Migration đổi số 004/005 → `011`/`012`; dùng cột `shelf`, `vol` của `009_fmcg` thay cho `shelf_days`, `vol_m3`; dữ liệu mẫu (khách, tải xe, kênh của đơn) vào `data/*.csv`. Nhật ký thao tác và chat nội bộ lọc theo quyền (`roles.AUDIT_PERM`). Đọc .xlsx bằng thư viện chuẩn, chặn file giải nén > 20MB.
- **Why:** PR viết trên main cũ (trước csv-data, `lock()`, `released`, giờ kho) nên nếu gộp nguyên sẽ: trùng số migration, ghi đè dữ liệu mẫu, mất khóa chống ghi trùng, duyệt kiểm kê ghi đè tồn (sai khi lô xuất trong lúc đếm), trả đơn xóa picks phá bất biến `reserved`, đối chiếu 3 chiều đếm cả lần soạn đã trả, và để role soạn hàng đọc chi tiết PO qua nhật ký.
- **Tradeoff:** nhiệt độ thùng xe là số mô phỏng (`temp_log_json`, nút "mô phỏng sự cố"); mã QR in ra là hình vẽ từ mã đơn, không quét được bằng máy quét thật (quét = gõ/đọc mã đơn); cân nặng, dễ vỡ, lead time của 35 SKU đang là mặc định (10 kg, 0, 2 ngày) chờ số thật trong `products.csv`; quyền rộng hơn trước: Nhập kho, Lưu kho được tạo PO, Xuất kho được tạo đơn bán.
- **Revisit when:** có cảm biến/temp_sim cho xe (thay `temp_log_json` mô phỏng), có máy quét mã vạch/QR thật, hoặc cần duyệt kiểm kê theo cấp (hiện `approval_level` chỉ là gợi ý, ai có `inv.adjust` cũng duyệt được).
### ADR-024: Nhiệt độ sống 1 giây; cảm biến im quá 10 giây thì về giá trị ổn định
- **Choice:** temp_sim chạy 4 nhịp/giây và gửi mỗi nhịp qua luồng gửi nền (`IngestClient.offer`: mạng chậm thì chỉ gửi bản mới nhất, vòng mô phỏng không chờ); địa chỉ `localhost` được gửi tới `127.0.0.1` (Windows thử IPv6 trước, mỗi lần gửi mất ~2 giây, đây là lý do chính bản cũ chỉ chạy ~1 nhịp/2 giây); tốc độ có thêm x10, x30, x120; trang sim cập nhật tại chỗ 4 lần/giây. StockOps: `core.SEEN` ghi lúc nhận số đo của từng khu; khu đã có số trong lần chạy này mà im quá `LOST = 10` giây thì `core.settle()` ghi `zones.temp` = giữa ngưỡng, bỏ dự báo, khu vào `GONE` và có 1 cảnh báo vừa `signal:SENSOR` (không nổi). `settle_now()` gọi ở đầu `GET /api/climate`, `/api/alerts`, `/api/dashboard`, không gọi trong `zone_status()`. Ô "Nhiệt độ kho" ở thanh bên (mọi role, `dash.view`) hỏi `GET /api/climate` mỗi 1 giây; màu từng khu (`level`) do máy chủ tính; trang Sơ đồ kho nghe sự kiện `climate` để đổi số tại chỗ.
- **Why:** chủ dự án thấy temp_sim "cứng, không mượt" (1 nhịp/giây, ở x60 mỗi nhịp nhảy 1 phút; trang vẽ lại cả khối mỗi giây) và StockOps giữ mãi số cuối khi temp_sim tắt (cảnh báo đỏ treo). Chủ dự án chọn giữ chiều cảm biến gửi lên (giống ESP32, ADR-002, ADR-020) thay vì StockOps hỏi temp_sim, và chọn 1 giây cho nhiệt độ. Vẫn là polling (< 10 người, API nhỏ: 1 câu SELECT 4 dòng), chưa tới ngưỡng SSE.
- **Tradeoff:** ghi database trong API GET (chỉ khi có khu vừa mất tín hiệu, transaction riêng có `lock`). Khu chưa từng có số trong lần chạy này giữ nguyên số trong database: khởi động lại StockOps khi temp_sim đang tắt thì số cuối còn đó tới khi temp_sim gửi lại. Cảm biến thật chết sẽ bị thay bằng giá trị ổn định, chỉ còn cảnh báo "mất tín hiệu" mức vừa: chấp nhận cho mô phỏng, phải xét lại khi có cảm biến thật. Độ ẩm giữ số cuối.
- **Revisit when:** có cảm biến thật (mất tín hiệu nên là cảnh báo cao, không thay bằng giá trị ổn định), có bảng `sensor_readings` (lưu lúc nhận số đo để không mất sau khi khởi động lại), hoặc > 10 người mở cùng lúc (cân nhắc SSE).

## Lộ trình triển khai (các bước)

Mỗi phase có **tiêu chí xong** — chưa đạt thì không sang phase sau.

Thứ tự đã đổi (chủ dự án chốt 2026-11-26): Phase 0 xong → **nhánh A** (Phase 5–7, gộp trong spec Kvis) → **nhánh B** (Phase 1–4). Số phase giữ nguyên để khớp các tài liệu cũ.

| Phase | Nội dung | Tiêu chí xong |
|---|---|---|
| **0. Dọn nền** (1–2 buổi) · ✅ xong | Bật WAL + `busy_timeout` trong `db()`; viết `migrate.py`, chuyển SCHEMA hiện tại thành `001_base.sql` (xử lý bảng `icons`); `.env` + python-dotenv; `FLASK_DEBUG` từ env; pin `requirements.txt`; test cho `do_pick` (đủ hàng, chia lô, thiếu hàng) nằm trong `tests/test_core.py` | test xanh; xóa wms.db chạy lại vẫn ra đúng dữ liệu mẫu |
| **1. Ingest + bảng time-series** (1 buổi) · nhánh B | Migration số kế tiếp còn trống lúc gộp (2026-11-29: `010_ai`, `011_ops_workflows`, `012_dock_reject` đã có chủ ở nhánh `tich-hop-pr`, nên dự kiến `013_timeseries.sql`; test `test_so_migration_lien_mach` ở nhánh đó bắt số trùng/nhảy cóc): `stores`, `sensor_readings`, `store_traffic`, `store_sales` (index theo `(key, ts)`); `features/ingest.py` nhận đơn lẻ + theo lô; ingest sensor cập nhật luôn `zones.temp/hum` để `get_alerts()` cũ chạy không cần sửa | `curl` POST 1 reading 10°C vào CHL → Dashboard hiện cảnh báo |
| **2. temp_sim** (2 buổi) · nhánh B | `sims/common/clock.py`, `client.py`; app 5101 với thanh trượt + nút sự cố; trang "Giám sát nhiệt độ" trong StockOps vẽ biểu đồ 1 giờ gần nhất (polling) | Bấm "hỏng máy nén" → trong ≤ 10s StockOps hiện cảnh báo |
| **3. store_sim** (2–3 buổi) · nhánh B | App 5102: cửa hàng, lượt khách, bán lẻ, tự đặt SO; `scripts/backfill.py --days 180` | Có ≥ 180 ngày `store_sales`; chạy live x60 trong 10 phút sinh ra SO mới trong trang Soạn hàng |
| **4. ML** (3–4 buổi) · nhánh B | `ml/features.py`; baseline; train demand + traffic; `evaluate.py` in MAE/WAPE so với baseline; `features/ml.py`; biểu đồ dự báo vs thực tế; gợi ý đặt hàng dùng dự báo (ROP = nhu cầu dự báo trong lead time + safety stock) thay cho `safety*2 - av` | Model thắng baseline trên 28 ngày cuối; API trả dự báo 7 ngày |
| **5. Agent + tool** (2–3 buổi) · nhánh A, làm trước · ⏳ xong code 2026-11-27, đã chấm 5/20 câu (5 đạt) | `010_ai.sql` (`chat_logs`, `agent_actions`, `doc_chunks`); `ai/llm.py`, `tools.py` (chỉ đọc), `agent.py`; `/api/chat`; nối `chat.js`; bộ 20 câu hỏi mẫu kèm đáp án | ≥ 16/20 câu trả lời đúng số liệu, mỗi câu ≤ 5 bước tool |
| **6. RAG** (2 buổi) · nhánh A | Viết 8–15 tài liệu trong `knowledge/`; `build_index.py`; tool `search_docs`; hiển thị nguồn trích dẫn | Bộ 15 câu hỏi tài liệu: đúng tài liệu nằm trong top-5 ≥ 80% |
| **7. Đề xuất hành động** (1–2 buổi) · nhánh A | `propose_po`, `propose_adjust`; thẻ xác nhận trong chat; trang lịch sử đề xuất | Hỏi "nên nhập gì?" → thẻ PO đúng SKU/số lượng; bấm xác nhận → PO xuất hiện ở trang Nhập hàng |

## Cost Estimate

- **Monthly now:** $0 — chạy local; LLM qua LM Studio (cần GPU đủ VRAM) hoặc gói miễn phí của 1 nhà cung cấp cloud (giới hạn thay đổi thường xuyên, kiểm tra trước khi dùng).
- **Monthly at next stage:** $5–20 nếu dùng LLM cloud trả phí cho demo + $4–6 VPS nếu deploy.

### Cost Traps
- **Agent nhân token:** mỗi bước tool gửi lại toàn bộ lịch sử. 5 bước × ~3k token = ~15k token/câu hỏi. Giới hạn `max_steps=5`, cắt lịch sử chat còn 6 lượt gần nhất.
- **RAG nhét quá nhiều:** top-k=4, mỗi đoạn ≤ 800 token là đủ.
- **Simulator x3600 để quên:** sinh ~30k dòng/giờ thực. Có nút dừng + script dọn dữ liệu cũ / gộp theo phút.
- **Model local nhỏ:** model < 7B gọi tool sai → trông như "agent ngu" nhưng là do model, không phải kiến trúc. Thử bằng API cloud trước khi kết luận.
- **API key:** chỉ nằm trong `.env` phía backend, `.env` phải nằm trong `.gitignore`; đặt hạn mức chi tiêu ngay khi tạo key.

## Agent Rules

- DO NOT add infrastructure that isn't solving a problem you have today.
- KEEP Flask + SQLite as the only backend. DO NOT introduce FastAPI, PostgreSQL, Docker, Redis, Celery, Kafka or MQTT unless a trigger in docs/architecture.md "Thêm Sau" is met.
- React and Next.js (with TypeScript and npm) ARE ALLOWED for the frontend, ONLY inside `web/`. Existing vanilla JS pages in `static/` stay valid; DO NOT rewrite a page unless the user asks for that page.
- Use Next.js as the single React setup. DO NOT add a second React toolchain (Vite, CRA) or another UI framework (Vue, Svelte, Angular) unless the user asks.
- `web/` MUST get and change data only through the Flask API (`/api/*`). Next.js route handlers, server actions and server components MUST NOT open `wms.db`, hold inventory rules or call the LLM.
- Each page MUST live in exactly one frontend. When a page moves to `web/`, remove its vanilla version in the same change.
- In dev, `web/` runs on :3000 and proxies `/api/*` to Flask :5000. In production, build `web/` as a static export served by Flask; DO NOT add a Node server unless the trigger in "Thêm Sau" is met.
- `web/` MUST reuse the design tokens in `static/css/theme.css`; DO NOT create a second palette.
- DO NOT put secrets in `NEXT_PUBLIC_*` variables. COMMIT `package-lock.json`; NEVER commit `node_modules/`, `.next/` or `out/`.
- FOLLOW the per-feature layout: backend blueprint in `wms/features/<name>.py` registered in `wms/__init__.py`; frontend page either in `static/js/features/<name>.js` registered in `static/js/app.js` (vanilla), or in `web/app/<name>/page.tsx` (Next.js).
- PUT all inventory business rules in `wms/core.py`. Every write MUST run inside a transaction via `core.run()` or `with con:`; a `with con:` block that writes MUST call `lock(con)` (`wms/db.py`) as its first statement, before any check it reads.
- NEVER change schema in `seed.py`. ADD a new numbered file in `wms/migrations/` instead.
- Sample data lives ONLY in `data/*.csv` (one file per table, loaded by `wms/csvdb.py`). DO NOT hard-code sample rows in Python. CSV is for seeding and viewing; the app reads and writes SQLite only.
- Roles and permissions MUST be defined only in `wms/roles.py`; every new `/api/*` route MUST be listed in `PERMS` there (`python -m unittest discover tests` checks this). NEVER commit passwords or password hashes for sample users.
- Login and permission checks live in `guard()` (`wms/features/auth.py`), deny by default. Frontend `can()` only hides buttons; NEVER rely on it for security. Use `can()` for every new action button.
- Simulators in `sims/` MUST NOT import from `wms/` or open `wms.db`. They talk to StockOps only over HTTP (`/api/ingest/*`, `/api/orders`).
- Backfill mode MUST only write `sensor_readings`, `store_traffic`, `store_sales`. It MUST NOT create orders or touch `batches`.
- Agent tools MUST be read-only, except `propose_*` tools which only insert into `agent_actions`. NEVER let the LLM call write endpoints directly.
- Live numbers (stock, alerts, KPI, forecasts) MUST come from tools. RAG (`search_docs`) is ONLY for documents in `knowledge/`.
- DO NOT use LangChain, LlamaIndex, CrewAI, AutoGen or any vector database service. Call the LLM with `requests` against an OpenAI-compatible `/chat/completions` endpoint configured in `.env` (default: OpenRouter), and use numpy cosine search over SQLite.
- DO NOT let the LLM write free-form SQL.
- Feature engineering MUST live in `ml/features.py` and be shared by training and prediction.
- Every model MUST be evaluated on a time-based holdout (last 28 days) against a seasonal-naive baseline; DO NOT deploy a model that does not beat it.
- NEVER put API keys in frontend code or commit `.env`.
- PREFER polling (3–5 s) for live views over WebSocket/SSE.
- Write code comments in Vietnamese; keep variable names short and consistent with the existing code (`con`, `rows`, `day`, `bad`, `log`).

## Changelog

| Date | Reason | Changes |
|------|--------|---------|
| 2026-11-20 | Initial generation (brownfield) | Chẩn đoán codebase hiện tại; thiết kế lớp ingest, simulator, ML, agent + RAG; lộ trình 8 phase |
| 2026-11-21 | Nối Kvis với OpenRouter | Thêm `wms/ai/llm.py`, `prompts.py`, `features/chat.py`, `.env.example`; ADR-010 (requests thay vì SDK openai); snapshot số liệu tạm thời trước khi có tool calling |
| 2026-11-25 | Chủ dự án cho phép kết hợp Next.js và React | ADR-011; thêm `web/` (tùy chọn) vào sơ đồ, cấu trúc thư mục và quy tắc; gỡ React khỏi danh sách cấm; backend giữ nguyên |
| 2026-11-25 | Bố cục kiểu SupplySight, kho 3D cơ bản | ADR-012; `/api/dashboard?days=`, `items`; `core.stock_status()`; `chart.js`, `wh3d.js` |
| 2026-11-25 | Dữ liệu user và role | ADR-013; `migrate.py`, `001_base.sql`, `002_users.sql`, `roles.py`, `docs/roles.md` |
| 2026-11-25 | Đăng nhập và chặn quyền | ADR-014; `features/auth.py`, `users.py`, `tests/test_auth.py` |
| 2026-11-26 | Kho 3D theo mặt bằng chữ U | ADR-012; migration 003; `/api/layout` có flow |
| 2026-11-26 | Review kiến trúc và luồng dữ liệu (planfirst brownfield) | Cập nhật Alignment Score (~85%); thêm `docs/review-2026-11-26.md`: race transaction, nghiệp vụ ngoài core.py, lỗi 500, mã hóa test |
| 2026-11-26 | Sửa race khi ghi đồng thời | ADR-015; `db.lock()`, migration 004 (UNIQUE số đơn), `run()` bắt IntegrityError, chống bấm đúp ở `core.js`, `tests/test_race.py`; Alignment ~90% |
| 2026-11-26 | Chốt thứ tự nhánh A trước, làm Phần 0 của spec Kvis | Mục Hiện trạng; `tests/test_core.py` (luật lõi, viết trước khi chuyển); `core.zone_status`, `reorder`/`reorder_qty` (trừ PO đang chờ nhận), `create_po`, `do_adjust`; route PO và điều chỉnh báo 400 khi body sai; sửa chỗ lệch (migration 004/005, auth, thứ tự phase); xóa `HUONG_DAN.txt`; tên StockOps ở mọi nơi |
| 2026-11-27 | Dữ liệu mẫu bằng CSV, danh mục FMCG 35 SKU | ADR-016; `data/*.csv` + `data/README.md`, `wms/csvdb.py`, `seed.py` chỉ còn nạp CSV, `database.py export`, migration `009_fmcg.sql`, trang SKU hiện thuộc tính mới, `tests/test_csvdb.py`; test cũ bỏ phụ thuộc số liệu mẫu cụ thể |
| 2026-11-29 | Dữ liệu mẫu đổi sang bộ năm 2025 (10 SKU, 365 ngày) | `data/StockOps_Data_2025.xlsx` là nguồn, `scripts/nap_xlsx.py` sinh `data/*.csv` + `ngay_goc.txt` = 2025-12-31 và tự đối chiếu sổ với tồn lô; chuyến xe, biên bản RTV, nhiệt độ hằng ngày chưa nạp vào app; test phụ thuộc mã SKU / số dòng cập nhật theo |
| 2026-11-28 | Deploy cho 2–10 máy trong LAN | ADR-017; `server.py` + `server.bat` (waitress), gunicorn chỉ cài trên Linux; migration không chạy trùng khi nhiều worker (`tests/test_migrate.py`); ngưỡng PostgreSQL đổi sang lỗi lock đo được |
| 2026-11-28 | Truy cập từ xa qua Cloudflare Tunnel | ADR-018; `auth.client_ip()`, `auth.Session` (cookie Secure qua tunnel), Origin nhận `APP_URL`; README hướng dẫn tunnel + Cloudflare Access; `tests/test_tunnel.py` |
| 2026-11-28 | Tách bản chạy thật khỏi thư mục dev | ADR-019; `E:\StockOps-live`, `capnhat.ps1`/`.bat`, `server.py --log`, task chạy bằng tài khoản người dùng; dev chạy cổng 5001; Cloudflare Browser Cache TTL = Respect Existing Headers |
| 2026-11-29 | Menu dọc bên trái, cảnh báo nổi cho admin và lưu kho | Spec `docs/superpowers/specs/2026-11-29-menu-trai-canh-bao-noi-design.md`; thanh bên chia nhóm (`GROUPS` trong `app.js`); `core.get_alerts()` thêm `key`; `GET /api/alerts` quyền `alert.view`; `static/js/alerts.js` hỏi mỗi 5 giây, cảnh báo mức cao nổi 8 giây rồi vào thanh bên, hết lỗi thì tự mất; `tests/test_alerts.py` |
| 2026-11-29 | Cổng ingest bản tối thiểu, nối `temp_sim` | ADR-020; `roles.KEYED`, `guard()` kiểm `X-Ingest-Key`; `core.set_climate()`; `features/ingest.py`; `tests/test_ingest.py` |
| 2026-11-27 | Kvis A1: agent tự gọi tool đọc dữ liệu | ADR-022 (số gốc trên nhánh là ADR-017, đổi khi gộp vì main đã dùng 017–020 và nhánh du-bao-som giữ 021); `wms/ai/tools.py` (8 tool chỉ đọc, lọc theo quyền role), `agent.py` (tối đa 5 bước, ghi `chat_logs`, không giữ khóa DB khi chờ LLM, lui về snapshot khi model không gọi được tool), `llm.chat` trả `tool_calls` + `NoTools`; migration `010_ai.sql`; dòng "Đã tra" trong chat; `scripts/eval_agent.py` + 20 câu. Chấm thật 5 câu: nemotron-3-nano-omni-30b-a3b-reasoning:free 5/5 (chọn làm mặc định), gemma-4-31b-it:free bị 429 chưa đo; còn 15 câu chạy tiếp bằng `--resume`. Dọn nợ: mọi khối ghi gọi `lock(con)` (`tests/test_rules.py`), model mặc định cố định thay `openrouter/free`. **Thứ tự gộp nhánh:** gộp `csv-data` (`009_fmcg.sql`) vào main TRƯỚC `kvis-a1` (`010_ai.sql`): `migrate()` bỏ qua mọi file có số ≤ `user_version`, nên database nào đã chạy 010 khi chưa có 009 sẽ không bao giờ chạy 009 nữa và phải reset |
| 2026-11-29 | Dự báo sớm nhiệt độ | ADR-021; `core.TREND`, `core.soon()`, cảnh báo `soon:<khu>` nổi màu vàng; `/api/alerts` hỏi mỗi 3 giây; nổi lại sau khi mất > 60 giây |
| 2026-11-29 | Gộp PR #2 (kvis-a1) và PR #1 (quy trình vận hành) vào nhánh `tich-hop-pr` | ADR-023; migration `011_ops_workflows`, `012_dock_reject`; `wms/xlsx.py`, `storage_ai.py`, `outbound_ai.py`, `features/collab.py`, trang Phối hợp; `data/customers.csv` + cột mới ở `sos`, `pos`, `vehicles`; `tests/test_workflows.py` viết lại không phụ thuộc dữ liệu mẫu; `test_so_migration_lien_mach` |
| 2026-11-29 | Nhiệt độ sống, mất tín hiệu thì ổn định | ADR-024; temp_sim 4 nhịp/giây, tốc độ x1/x10/x30/x60/x120/x600/x3600, trang cập nhật tại chỗ; `core.SEEN/GONE/settle`, `GET /api/climate`, `static/js/climate.js`, cảnh báo `signal:SENSOR` |

---
To update, run `/planfirst` again.
