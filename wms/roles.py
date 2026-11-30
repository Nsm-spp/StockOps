"""Vai trò (role) và quyền. Nơi DUY NHẤT định nghĩa role nào được làm gì.

Thêm API mới thì phải khai báo ở PERMS, nếu không tests/test_roles.py sẽ báo lỗi.
Việc chặn nằm ở guard() trong wms/features/auth.py.
"""
ROLES = {
    "admin": "Quản trị",
    "inbound": "Nhập kho",
    "storage": "Lưu kho",
    "picking": "Soạn hàng",
    "shipping": "Xuất kho",
}
ALL = set(ROLES)

# quyền -> (mô tả, các role được dùng, các API thuộc quyền này)
PERMS = {
    "dash.view": ("Xem Tổng quan toàn kho: chỉ số, cảnh báo (chỉ Quản lý kho)", {"admin"}, {"GET /api/dashboard"}),
    "temp.view": ("Xem nhiệt độ sống ở thanh bên (1 giây/lần, ADR-024)", ALL, {"GET /api/climate"}),
    "alert.view": ("Nhận cảnh báo nổi, xem cảnh báo ở thanh bên", {"admin", "storage"}, {"GET /api/alerts"}),
    "chat.use": ("Hỏi trợ lý Kvis", ALL, {"GET /api/chat/status", "POST /api/chat"}),
    "collab.use": ("Chat nội bộ và xem nhật ký thao tác liên phòng ban", ALL, {
        "GET /api/collab/audit", "GET /api/collab/messages", "POST /api/collab/messages",
    }),
    "sku.view": ("Xem danh mục SKU", ALL, {"GET /api/products"}),
    "sku.edit": ("Thêm, xóa SKU", {"admin"}, {"POST /api/products", "DELETE /api/products/<int:pid>"}),
    "po.view": ("Xem đơn mua (PO), kế hoạch nhập, hồ sơ đối chiếu lệch và biên bản từ chối tại Dock", {"admin", "inbound", "storage"}, {
        "GET /api/pos", "GET /api/pos/rejections", "GET /api/ai/inbound/analysis", "GET /api/inbound/workstation/queue",
        "GET /api/inbound/workstation/orders/<int:po_id>",
        "GET /api/ai/health", "GET /api/ai/recommendations", "GET /api/ai/recommendations/<int:rec_id>",
        "POST /api/ai/recommendations/refresh", "POST /api/ai/assistant",
    }),
    "po.create": ("Tiếp nhận lịch đơn mua (PO) từ Bộ phận Mua hàng & tải file Excel/CSV PO", {"admin", "inbound"}, {
        "POST /api/pos", "POST /api/pos/parse",
    }),
    "po.receive": ("Lập kế hoạch ASN/Dock, cấp thẻ cổng, đối chiếu chuẩn PO, nhận hàng tại Dock và từ chối tại Dock", {"admin", "inbound"}, {
        "POST /api/pos/<int:po_id>/asn",
        "POST /api/pos/<int:po_id>/validate",
        "POST /api/pos/<int:po_id>/schedule",
        "POST /api/pos/<int:po_id>/area-ready",
        "POST /api/pos/<int:po_id>/rewind",
        "POST /api/pos/<int:po_id>/arrive",
        "POST /api/pos/<int:po_id>/reconcile",
        "POST /api/pos/<int:po_id>/receive",
        "POST /api/pos/<int:po_id>/reject",
        "POST /api/inbound/workstation/sessions/switch",
        "POST /api/inbound/workstation/sessions/<int:session_id>/draft",
        "POST /api/inbound/workstation/sessions/<int:session_id>/pause",
        "POST /api/inbound/workstation/sessions/<int:session_id>/resume",
        "POST /api/inbound/workstation/sessions/<int:session_id>/tasks/<task_id>/validate",
        "POST /api/inbound/workstation/sessions/<int:session_id>/tasks/<task_id>/complete",
    }),
    "ai.recommend.manage": ("Tiếp nhận, bỏ qua và xác minh đề xuất Kvis Inbound", {"admin", "inbound"}, {
        "POST /api/ai/recommendations/<int:rec_id>/decision",
    }),
    "map.view": ("Xem sơ đồ kho 2D, 3D", {"admin", "inbound", "storage", "picking"}, {"GET /api/layout"}),
    "inv.view": ("Xem tồn kho, phân tích Slotting/ROP/SLOB, gợi ý vị trí và phiếu yêu cầu đặt hàng", {"admin", "inbound", "storage", "picking"}, {
        "GET /api/inventory", "GET /api/storage/intel", "POST /api/storage/slot-suggest", "GET /api/storage/purchase-requests",
    }),
    "inv.adjust": ("Bố trí kệ, lập phiếu yêu cầu đặt hàng, điều chỉnh định mức/tồn, kiểm kê RCA, QC, xử lý SLOB và chốt lệch PO", {"admin", "storage"}, {
        "POST /api/storage/batches/<int:bid>/putaway",
        "POST /api/storage/purchase-requests",
        "POST /api/storage/products/<int:pid>/policy",
        "POST /api/inventory/<int:bid>/adjust",
        "POST /api/inventory/<int:bid>/quality",
        "POST /api/inventory/bulk-quality",
        "POST /api/storage/transfers",
        "POST /api/storage/transfers/<int:tid>/confirm",
        "POST /api/storage/counts",
        "POST /api/storage/counts/batch-open",
        "POST /api/storage/counts/<int:cid>/rca-preview",
        "POST /api/storage/counts/<int:cid>/submit",
        "POST /api/storage/slob-decisions",
        "POST /api/storage/discrepancies/<int:did>/resolve",
    }),
    "inv.approve": ("Duyệt điều chỉnh tồn sau kiểm kê và duyệt Phiếu hủy hàng Mẫu 03-HH (Quản lý kho phê duyệt)", {"admin"}, {
        "POST /api/storage/counts/<int:cid>/approve",
        "POST /api/storage/slob-decisions/<int:did>/approve",
    }),
    "po.reorder": ("Phê duyệt phiếu yêu cầu đặt hàng chuyển Bộ phận Mua hàng (Quản lý kho duyệt)", {"admin"}, {
        "POST /api/storage/purchase-requests/<int:rid>/approve",
    }),
    "inv.export": ("Xuất file CSV tồn kho", {"admin", "storage"}, {"GET /api/export/inventory.csv"}),
    "so.view": ("Xem đơn bán, bảng soạn hàng/đóng gói, đội xe và điều phối xuất", {"admin", "picking", "shipping"}, {
        "GET /api/orders", "GET /api/outbound/board", "GET /api/picking/sla",
    }),
    "so.create": ("Tạo đơn bán (SO) và bóc tách file đơn hàng", {"admin", "shipping"}, {
        "POST /api/orders", "POST /api/outbound/parse",
    }),
    "so.pick": ("Soạn hàng theo FEFO, Pick List (Single/Batch/Zone), quét tại kệ & báo sự cố", {"admin", "picking"}, {
        "POST /api/orders/<int:so_id>/pick",
        "POST /api/orders/<int:so_id>/unpick",
        "POST /api/picking/lists",
        "POST /api/picking/lists/<int:pl_id>/scan-stop",
        "POST /api/picking/lists/<int:pl_id>/report-issue",
    }),
    "so.pack": ("Bàn đóng gói Scan-to-Verify, trừ vật tư & in nhãn A6", {"admin", "picking"}, {
        "POST /api/packing/orders/<int:so_id>/verify",
        "POST /api/packing/orders/<int:so_id>/complete",
    }),
    "so.cancel": ("Hủy đơn bán chưa xuất kho", {"admin", "picking"}, {"POST /api/orders/<int:so_id>/cancel"}),
    "so.ship": ("Đối chiếu 3 chiều, ghép chuyến LIFO, xếp Dock, quét QR và xuất kho", {"admin", "shipping"}, {
        "POST /api/orders/<int:so_id>/ship",
        "POST /api/outbound/orders/<int:so_id>/audit",
        "POST /api/outbound/consolidate",
        "POST /api/outbound/trips/<int:tid>/safety-check",
        "POST /api/outbound/schedule-docks",
        "POST /api/outbound/trips/<int:tid>/start-load",
        "POST /api/outbound/trips/<int:tid>/scan",
        "POST /api/outbound/trips/<int:tid>/dispatch",
        "POST /api/outbound/staging/<int:so_id>/action",
    }),
    "so.deliver": ("Xác nhận đã giao (e-POD) và xử lý cảnh báo giao vận", {"admin", "shipping"}, {
        "POST /api/orders/<int:so_id>/deliver",
        "POST /api/outbound/trips/<int:tid>/alert",
    }),
    "ret.manage": ("Lập và xem Phiếu trả hàng Mẫu 04-TH (Khách trả về kho / Kho xuất trả NCC)", {"admin", "inbound", "storage", "shipping"}, {
        "GET /api/returns",
        "POST /api/returns",
    }),
    "ana.view": ("Xem trang Phân tích", {"admin"}, {"GET /api/analytics"}),
    "vision.scan": ("Quét ảnh nhận diện SKU (CV)", ALL, {"GET /api/vision/status", "POST /api/vision/scan"}),
}
PUBLIC = {"GET /api/me", "POST /api/login", "POST /api/logout"}   # API không cần đăng nhập
ANY = {"POST /api/password"}   # API chỉ cần đăng nhập, role nào cũng được
# API cho máy gửi dữ liệu vào (simulator, cảm biến ESP32): không đăng nhập, kiểm header X-Ingest-Key = INGEST_KEY trong .env.
# .env chưa đặt INGEST_KEY thì các API này bị tắt (403), để bản chạy thật mở ra Internet không bị ai bơm số giả.
KEYED = {"POST /api/ingest/sensor"}
_BY_API = {a: p for p, (_, _, apis) in PERMS.items() for a in apis}


def perm_of(api):
    """Quyền cần có để gọi API (vd "POST /api/pos"); API chưa khai báo thì None."""
    return _BY_API.get(api)


def can(role, perm):
    """role có quyền perm không. Role hoặc quyền lạ thì từ chối."""
    return perm in PERMS and role in PERMS[perm][1]


# Nhật ký thao tác (audit_logs.module) -> quyền cần có để đọc dòng của module đó. Thiếu bước lọc này thì
# nhật ký thành đường vòng qua phân quyền (vd role soạn hàng không có po.view vẫn đọc được chi tiết PO).
AUDIT_PERM = {"inbound": "po.view", "storage": "inv.view", "picking": "so.view", "shipping": "so.view"}


def audit_mods(role):
    """Các module nhật ký mà role được đọc."""
    return [m for m, p in AUDIT_PERM.items() if can(role, p)]


def table():
    """Bảng quyền dạng Markdown cho docs/roles.md (chạy: python -m wms.roles)."""
    out = ["| Chức năng | " + " | ".join(ROLES.values()) + " |", "|---|" + ":---:|" * len(ROLES)]
    for text, who, _ in PERMS.values():
        out.append(f"| {text} | " + " | ".join("✓" if r in who else "" for r in ROLES) + " |")
    return "\n".join(out)


if __name__ == "__main__":
    import sys
    sys.stdout.reconfigure(encoding="utf-8")
    print(table())
