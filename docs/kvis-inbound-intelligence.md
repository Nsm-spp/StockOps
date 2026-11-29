# Kvis Inbound Intelligence

## Kiến trúc

`wms/inbound_intelligence.py` là rules engine xác định, chạy trên PO lấy bằng truy vấn tham số hóa. `wms/ai/inbound.py` chỉ cung cấp tool đọc có allowlist và hội thoại OpenAI-compatible qua `wms/ai/llm.py`. Model không nhận SQL hay tool ghi. `wms/features/inbound.py` kiểm soát API bằng permission `po.view`; recommendations/runs lưu riêng trong SQLite qua migration 013. Người dùng tiếp tục xác nhận nghiệp vụ trên workflow inbound hiện hữu.

## Cấu hình local

Trong `.env` đặt `OPENROUTER_API_KEY` (hoặc giữ `LLM_API_KEY` hiện tại), `OPENROUTER_BASE_URL=https://openrouter.ai/api/v1`, `INBOUND_MODEL=qwen/qwen3.5-35b-a3b`, `OPENROUTER_TIMEOUT=30`, `AI_ENABLED=true`. `INBOUND_MODEL` chỉ chọn model riêng cho Inbound; key dùng chung, chỉ đọc ở backend. Có thể tiếp tục dùng `LLM_BASE_URL` và `LLM_API_KEY` cho tương thích.

OpenRouter hiện liệt kê model [Qwen3.5-35B-A3B](https://openrouter.ai/qwen/qwen3.5-35b-a3b) và nêu hỗ trợ function calling; trang model cho biết tool calling được phục vụ bởi 5/7 provider. Việc gọi live vẫn cần API key hợp lệ và phụ thuộc provider được chọn.

Chạy `python app.py`, đăng nhập bằng role có `po.view`, mở Nhập hàng. Khi AI tắt hoặc thiếu key, phân tích quy tắc vẫn dùng được; hội thoại báo rõ AI chưa sẵn sàng. Migration tự chạy lúc khởi tạo app theo cơ chế hiện tại.

## API

- `GET /api/ai/health`: trạng thái cấu hình, model và timeout, không trả secret.
- `GET /api/ai/inbound/analysis`: thống kê/findings có evidence từ rules engine.
- `GET /api/ai/recommendations`: đề xuất đang pending/accepted.
- `GET /api/ai/recommendations/<id>`: chi tiết đề xuất và lịch sử trạng thái.
- `POST /api/ai/recommendations/refresh`: chạy lại rules, lưu run và recommendation; không thay đổi PO.
- `POST /api/ai/assistant`: body `{ "text": "...", "history": [] }`; Agent tối đa 3 vòng tool. Response giữ `reply` để tương thích và trả thêm `reply_markdown` cùng `format: "markdown"`; nội dung chỉ gồm câu trả lời Markdown, còn thông tin model/tools ở các trường riêng.

Kvis Inbound yêu cầu câu trả lời tiếng Việt có cấu trúc, giải thích kết luận từ bằng chứng và nêu rõ phần chưa xác định. UI render heading, danh sách, bảng, code fence và syntax highlighting bằng các thư viện frontend được đóng gói trong `static/vendor/` (Marked + Highlight.js); DOMPurify sanitize HTML trước khi hiển thị. Chat vẫn hiện văn bản thuần nếu một thư viện không khởi tạo được.
- `POST /api/ai/recommendations/<id>/decision`: `{ "decision": "accepted|dismissed|completed", "note": "..." }`; chỉ admin/inbound. Hoàn tất chỉ được xác nhận khi finding tương ứng không còn.

## Giới hạn nghiệp vụ

HSD tối thiểu theo loại hàng, định nghĩa số lượng bất thường và ngưỡng thời gian PO bị tắc chưa được xác định trong cấu hình hiện có. Analyzer nêu đây là `policy_unknown`; không tự tạo kết luận. Tool trả tối đa 30 PO khi liệt kê, truy vấn tổng hợp giới hạn 500 PO. `get_inventory_status` dùng logic tồn khả dụng hiện có, cần quyền `inv.view`; SKU lạ báo không tìm thấy, SKU chưa có lô trả tồn khả dụng bằng 0. Recommendation được tạo từ finding có evidence qua validator deterministic, fingerprint chống trùng và hết hạn sau 24 giờ khi finding không còn. Lifecycle được ghi event history; accept/dismiss không chạy thao tác WMS.

## Kiểm tra

Chạy `python -m unittest discover tests`; trên Windows PowerShell có thể đặt `$env:PYTHONUTF8=1` để console in log tiếng Việt. Test provider mock không xác minh quyền truy cập model trực tiếp. Để kiểm tra OpenRouter thật cần API key hợp lệ trong `.env`; kiểm tra bằng `GET /api/ai/health`, sau đó gửi một câu hỏi inbound tới `/api/ai/assistant`.
