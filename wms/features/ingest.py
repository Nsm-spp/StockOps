"""Feature: Cổng nhận dữ liệu từ bên ngoài (simulator trong sims/, sau này cảm biến ESP32 thật).
Không đăng nhập: guard() kiểm header X-Ingest-Key (roles.KEYED). Hợp đồng dữ liệu: sims/temp_sim/README.md.
Bản tối thiểu: chỉ ghi nhiệt độ, độ ẩm hiện tại vào zones; chưa lưu lịch sử (bảng sensor_readings làm sau)."""
from flask import Blueprint

from ..core import run, set_climate
from ..db import bad, body

bp = Blueprint("ingest", __name__)
MAX = 500   # số bản ghi tối đa mỗi lần gửi (temp_sim chia lô đúng 500)


@bp.post("/api/ingest/sensor")
def api_sensor():
    """Nhận {source, readings: [{sensor_id, zone, temp, hum, ts, ...}]} hoặc 1 bản ghi {zone, temp, hum}.
    Dữ liệu lịch sử (source kết thúc bằng backfill) bị từ chối: luật dự án cấm backfill ghi vào zones."""
    d = body()
    if "zone" in d:   # cảm biến gửi lẻ 1 bản ghi
        d = {"readings": [d]}
    reads = d.get("readings")
    if str(d.get("source") or "").endswith("backfill"):
        return bad("Bản này chưa lưu dữ liệu lịch sử (backfill), chỉ nhận số đo hiện tại")
    if not isinstance(reads, list) or not reads:
        return bad("Cần readings là danh sách bản ghi {zone, temp, hum}")
    if len(reads) > MAX:
        return bad(f"Tối đa {MAX} bản ghi mỗi lần, đang gửi {len(reads)}")
    return run(set_climate, reads)
