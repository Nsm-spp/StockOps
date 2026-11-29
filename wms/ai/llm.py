"""Gọi LLM qua API chuẩn OpenAI (mặc định: OpenRouter).

Cấu hình nằm trong file .env (KHÔNG commit lên GitHub):
    LLM_BASE_URL = https://openrouter.ai/api/v1
    LLM_API_KEY  = sk-or-...
    LLM_MODEL    = nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free

Đổi nhà cung cấp (LM Studio chạy local, Gemini...) chỉ cần đổi 3 dòng trên,
không phải sửa code, vì các bên đều nói chung "ngôn ngữ" /chat/completions.
"""
import os
import time

import requests

TIMEOUT = 30


class LLMError(Exception):
    """Lỗi khi gọi LLM, kèm câu giải thích tiếng Việt để hiện cho người dùng."""


class NoTools(LLMError):
    """Model đang cấu hình không hỗ trợ gọi tool -> agent lui về cách dán ảnh chụp số liệu."""


def cfg():
    """Đọc cấu hình từ biến môi trường (do .env nạp vào lúc khởi động)."""
    model = os.getenv("OPENROUTER_MODEL", os.getenv("LLM_MODEL", "qwen/qwen3.5-35b-a3b")).strip()
    try:
        timeout = max(1, min(120, int(os.getenv("OPENROUTER_TIMEOUT", "30"))))
    except ValueError:
        timeout = 30
    return {
        "url": os.getenv("OPENROUTER_BASE_URL", os.getenv("LLM_BASE_URL", "https://openrouter.ai/api/v1")).rstrip("/"),
        "key": os.getenv("OPENROUTER_API_KEY", os.getenv("LLM_API_KEY", "")).strip(),
        "model": model,
        "inbound_model": os.getenv("INBOUND_MODEL", "qwen/qwen3.5-35b-a3b").strip(),
        "vision_model": os.getenv("VISION_MODEL", "").strip() or model,
        "site": os.getenv("APP_URL", "http://localhost:5000"),
        "name": os.getenv("APP_NAME", "StockOps"),
        "timeout": timeout,
        "enabled": os.getenv("AI_ENABLED", "true").strip().lower() not in ("0", "false", "no", "off"),
    }


def ready():
    """Đã có API key chưa? (không trả key ra ngoài, chỉ trả đúng/sai)"""
    c = cfg()
    return c["enabled"] and bool(c["key"])


# Lỗi HTTP thường gặp -> câu giải thích dễ hiểu
ERRS = {
    400: "Yêu cầu không hợp lệ (thường do tên model trong LLM_MODEL bị sai).",
    401: "API key sai hoặc đã bị thu hồi. Kiểm tra LLM_API_KEY trong file .env.",
    402: "Tài khoản OpenRouter hết credit. Nạp thêm hoặc đổi sang model có đuôi :free.",
    403: "Nội dung bị bộ lọc của nhà cung cấp chặn.",
    404: "Không tìm thấy model. Kiểm tra lại LLM_MODEL trên openrouter.ai/models.",
    408: "Model trả lời quá lâu, thử lại sau.",
    429: "Gửi quá nhiều yêu cầu (model miễn phí bị giới hạn lượt). Đợi một lúc rồi thử lại.",
    502: "Nhà cung cấp model đang lỗi, thử lại hoặc đổi model khác.",
    503: "Không có nhà cung cấp nào phục vụ model này lúc này, thử model khác.",
}


def chat(msgs, tools=None, temp=0.3, max_out=800, model=None):
    """Gửi danh sách tin nhắn cho LLM. Trả về dict:
        text  : câu trả lời (được phép rỗng khi model gọi tool)
        calls : nguyên mảng tool_calls của API [{"id", "type", "function": {"name", "arguments"}}], không có = []
        model : tên model đã dùng
        usage : số token {"prompt_tokens", "completion_tokens"} (nếu nhà cung cấp trả về)

    msgs: [{"role": "system"|"user"|"assistant"|"tool", "content": "..."}] (content có thể là mảng multimodal)
    tools: danh sách schema tool kiểu OpenAI; None = không cho model gọi tool.
    temp: độ "sáng tạo" (0 = chắc chắn, 1 = bay bổng). Trợ lý kho nên để thấp.
    max_out: số token tối đa của câu trả lời (chặn tốn chi phí).
    model: ghi đè tên model (vd VISION_MODEL); để None thì dùng LLM_MODEL.
    """
    c = cfg()
    if not c["enabled"]:
        raise LLMError("AI đang tắt theo cấu hình AI_ENABLED.")
    if not c["key"]:
        raise LLMError("Chưa cấu hình OPENROUTER_API_KEY trong file .env.")
    use_model = (model or "").strip() or c["model"]

    req = {"model": use_model, "messages": msgs, "temperature": temp, "max_tokens": max_out}
    if tools:
        req["tools"] = tools
    try:
        r = None
        for attempt in range(2):
            r = requests.post(
                f"{c['url']}/chat/completions",
                headers={"Authorization": f"Bearer {c['key']}", "Content-Type": "application/json",
                         "HTTP-Referer": c["site"], "X-OpenRouter-Title": c["name"]},
                json=req, timeout=c["timeout"],
            )
            if r.status_code not in (429, 502, 503, 504) or attempt:
                break
            time.sleep(0.25)
    except requests.Timeout:
        raise LLMError("Hết thời gian chờ model trả lời. Thử lại sau.")
    except requests.ConnectionError:
        raise LLMError("Không kết nối được tới máy chủ LLM. Kiểm tra mạng hoặc LLM_BASE_URL.")
    except requests.RequestException as e:
        raise LLMError(f"Lỗi kết nối tới dịch vụ LLM: {type(e).__name__}.") from None

    # Lỗi HTTP: ưu tiên câu giải thích của mình, kèm thông báo gốc để dễ debug
    if r.status_code != 200:
        try:
            raw = r.json().get("error", {}).get("message", "")
        except ValueError:
            raw = r.text[:200]
        # OpenRouter báo model không gọi được tool bằng 404/400, vd "No endpoints found that support tool use".
        # Phải có cả "tool" lẫn "support"/"endpoint": lỗi do chính request (vd "tool_call_id" sai) không được coi là thiếu tool.
        low = str(raw).lower()
        if tools and r.status_code in (400, 404) and "tool" in low and ("support" in low or "endpoint" in low):
            raise NoTools(f"Model hiện tại không hỗ trợ gọi tool. ({raw})")
        msg = ERRS.get(r.status_code, f"Lỗi {r.status_code} từ máy chủ LLM.")
        raise LLMError(f"{msg} ({raw})" if raw else msg)

    try:
        d = r.json()
    except (ValueError, TypeError):
        raise LLMError("Máy chủ LLM trả về JSON không hợp lệ.") from None
    # Có khi HTTP 200 nhưng bên trong vẫn báo lỗi (nhà cung cấp phía sau gặp sự cố)
    if d.get("error"):
        raise LLMError("Model báo lỗi: " + str(d["error"].get("message", d["error"])))
    try:
        m = d["choices"][0]["message"]
    except (KeyError, IndexError, TypeError):
        raise LLMError("Phản hồi của model không đúng định dạng.")
    text, calls = (m.get("content") or "").strip(), m.get("tool_calls") or []
    if not text and not calls:   # có tool call thì được phép không có chữ
        raise LLMError("Model trả về câu trả lời rỗng, thử hỏi lại.")
    return {"text": text, "calls": calls, "model": d.get("model", use_model), "usage": d.get("usage") or {}}
