"""Chạy: python -m unittest tests.test_workflows   (quy trình Nhập / Lưu kho / Xuất kho / Phối hợp của PR #1)

Mỗi test tự dựng SKU, lô, khách riêng (tên chứa "thử") nên không phụ thuộc dữ liệu mẫu trong data/*.csv.
Cuối mỗi luồng có ghi kho đều kiểm sổ giao dịch khớp tồn từng lô (core.ledger_gaps).
"""
import io
import os
import secrets
import shutil
import tempfile
import unittest
import zipfile

from wms import core, create_app
from wms import db as dbm
from wms.ai.prompts import agent_system
from wms.db import day
from wms.users import set_password

PW = secrets.token_urlsafe(12)   # mật khẩu thử, sinh ngẫu nhiên mỗi lần chạy
USERS = ("admin", "nhap01", "luu01", "soan01", "xuat01")


def xlsx(rows_data):
    """Tạo file .xlsx tối thiểu (1 sheet, ô chữ inline) trong bộ nhớ."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        trs = []
        for ri, row in enumerate(rows_data, 1):
            cs = "".join(f'<c r="{chr(65 + ci)}{ri}" t="inlineStr"><is><t>{v}</t></is></c>' for ci, v in enumerate(row))
            trs.append(f'<row r="{ri}">{cs}</row>')
        zf.writestr("xl/worksheets/sheet1.xml", '<?xml version="1.0" encoding="UTF-8"?><worksheet '
                    'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                    f'<sheetData>{"".join(trs)}</sheetData></worksheet>')
    buf.seek(0)
    return buf


class Base(unittest.TestCase):
    def setUp(self):
        self.old, self.tmp = dbm.DB, tempfile.mkdtemp()
        dbm.DB = os.path.join(self.tmp, "test.db")
        self.app = create_app()
        con = self.con = dbm.db()
        with con:
            for u in USERS:
                set_password(con, u, PW)
            ins = "INSERT INTO products (sku,name,cat,unit,storage,price,safety,shelf,vol,weight_kg) VALUES (?,?,?,?,?,?,?,?,?,?)"
            self.dry = con.execute(ins, ("SKU-WD", "Bánh quy thử Zeta", "Thử", "thùng", "dry", 100000, 10, 365, 0.03, 9)).lastrowid
            self.chl = con.execute(ins, ("SKU-WC", "Sữa mát thử Omega", "Thử", "thùng", "chilled", 200000, 10, 30, 0.02, 6)).lastrowid
            self.cos = con.execute(ins, ("SKU-WM", "Dầu gội thử Sigma", "Thử", "thùng", "cosmetics", 300000, 10, 1000, 0.02, 8)).lastrowid
            con.executemany("INSERT INTO customers (name,channel,min_shelf_pct,route_zone) VALUES (?,?,?,?)",
                            [("Siêu thị thử A", "sieuthi", 65, "Q9"), ("Tạp hóa thử B", "taphoa", 40, "Q9")])

    def tearDown(self):
        self.con.close()
        dbm.DB = self.old
        shutil.rmtree(self.tmp, ignore_errors=True)

    def login(self, user):
        c = self.app.test_client()
        self.assertEqual(c.post("/api/login", json={"user": user, "pass": PW}).status_code, 200)
        return c

    def batch(self, pid, no, exp, qty, zone):
        """Lô thử ở ô trống đầu tiên của khu; exp = số ngày tới hạn. Ghi sổ IN để sổ khớp tồn."""
        with self.con:
            dbm.lock(self.con)
            b = core.free_bin(self.con, zone)
            bid = self.con.execute("INSERT INTO batches (product_id,batch_no,exp,qty,zone,bin) VALUES (?,?,?,?,?,?)",
                                   (pid, no, day(exp), qty, zone, b)).lastrowid
            dbm.log(self.con, "IN", pid, no, qty, "Lô thử", bid=bid)
        return bid

    def po(self, c, pid, qty, **asn):
        r = c.post("/api/pos", json={"product_id": pid, "qty": qty, "eta": day(1), **asn})
        self.assertEqual(r.status_code, 200, r.get_json())
        no = r.get_json()["po_no"]
        return self.con.execute("SELECT id FROM pos WHERE po_no=?", (no,)).fetchone()[0]

    def so(self, c, pid, qty, customer):
        r = c.post("/api/orders", json={"product_id": pid, "qty": qty, "customer": customer, "due": day(1)})
        self.assertEqual(r.status_code, 200, r.get_json())
        return self.con.execute("SELECT id FROM sos WHERE so_no=?", (r.get_json()["so_no"],)).fetchone()[0]

    def val(self, sql, args=()):
        return self.con.execute(sql, args).fetchone()[0]

    def ledger_ok(self):
        self.assertEqual(core.ledger_gaps(self.con), [], "sổ giao dịch lệch tồn lô")


class InboundTest(Base):
    def test_kvis_inbound_analysis_refresh_and_recommendation_store(self):
        c = self.login("nhap01")
        self.po(c, self.dry, 17)
        analysis = c.get("/api/ai/inbound/analysis")
        self.assertEqual(analysis.status_code, 200)
        self.assertGreaterEqual(analysis.get_json()["stats"]["missing_asn"], 1)
        refreshed = c.post("/api/ai/recommendations/refresh", json={})
        self.assertEqual(refreshed.status_code, 201, refreshed.get_json())
        items = c.get("/api/ai/recommendations").get_json()["items"]
        self.assertTrue(any(r["po_no"] for r in items))
        self.assertEqual(c.get("/api/ai/health").status_code, 200)
        denied = self.login("soan01").post("/api/ai/recommendations/refresh", json={})
        self.assertEqual(denied.status_code, 403)

    def test_inventory_tool_existing_missing_empty_and_permissions(self):
        from wms.ai.inbound import call_tool
        before = self.con.execute("SELECT COUNT(*) FROM batches").fetchone()[0]
        empty = call_tool(self.con, {"role": "inbound"}, "get_inventory_status", '{"sku":"SKU-WD"}')
        self.assertEqual(empty["available"], 0)
        self.assertEqual(empty["sku"], "SKU-WD")
        self.con.execute("INSERT INTO batches(product_id,batch_no,exp,qty,zone,bin) VALUES(?,?,?,?,?,?)",
                         (self.dry, "INV-TOOL", day(100), 6, "DRY", 70))
        after_insert = self.con.execute("SELECT COUNT(*) FROM batches").fetchone()[0]
        populated = call_tool(self.con, {"role": "inbound"}, "get_inventory_status", '{"sku":"SKU-WD"}')
        self.assertEqual(populated["available"], 6)
        self.assertIn("error", call_tool(self.con, {"role": "inbound"}, "get_inventory_status", '{"sku":"NO-SUCH-SKU"}'))
        denied = call_tool(self.con, {"role": "shipping"}, "get_inventory_status", '{"sku":"SKU-WD"}')
        self.assertIn("error", denied)
        self.assertEqual(after_insert, before + 1)
        self.assertEqual(self.con.execute("SELECT COUNT(*) FROM batches").fetchone()[0], after_insert)

    def test_recommendation_lifecycle_validates_completion_and_records_history(self):
        inbound = self.login("nhap01")
        self.po(inbound, self.dry, 17)
        self.assertEqual(inbound.post("/api/ai/recommendations/refresh", json={}).status_code, 201)
        rec = inbound.get("/api/ai/recommendations").get_json()["items"][0]
        rec_id = rec["id"]
        self.assertEqual(inbound.post(f"/api/ai/recommendations/{rec_id}/decision", json={"decision":"completed"}).status_code, 409)
        self.assertEqual(inbound.post(f"/api/ai/recommendations/{rec_id}/decision", json={"decision":"accepted"}).status_code, 200)
        # Chỉ hoàn tất khi finding không còn: cập nhật chứng từ qua workflow nghiệp vụ test.
        po_id = rec["po_id"]
        with self.con:
            dbm.lock(self.con)
            self.con.execute("UPDATE pos SET asn_no='ASN-TEST',asn_exp=? WHERE id=?", (day(90), po_id))
        self.assertEqual(inbound.post(f"/api/ai/recommendations/{rec_id}/decision", json={"decision":"completed"}).status_code, 200)
        details = inbound.get(f"/api/ai/recommendations/{rec_id}").get_json()
        self.assertEqual(details["status"], "completed")
        self.assertEqual([e["to_status"] for e in details["history"]], ["accepted", "completed"])
        self.assertEqual(self.login("xuat01").post(f"/api/ai/recommendations/{rec_id}/decision", json={"decision":"dismissed"}).status_code, 403)

    def test_recommendation_validator_rejects_tampering_and_unauthorized_user(self):
        from wms.inbound_intelligence import analyze_pos, validate_recommendation
        self.po(self.login("nhap01"), self.dry, 13)
        po = dict(self.con.execute("SELECT o.*,p.sku,p.name,p.unit,p.supplier,p.storage,p.shelf FROM pos o JOIN products p ON p.id=o.product_id ORDER BY o.id DESC LIMIT 1").fetchone())
        finding = next(f for f in analyze_pos([po])["findings"] if f["field"] == "asn_no")
        rec = {"entity_type":"purchase_order", "entity_id":po["po_no"], "priority":finding["severity"],
               "category":finding["field"], "title":finding["message"], "reason":finding["condition"],
               "evidence":finding["evidence"], "suggested_action":finding["suggested_action"],
               "target_page":"/#/inb", "target_step":"cv1"}
        self.assertTrue(validate_recommendation(self.con, {"role":"inbound"}, rec)[0])
        bad_evidence = {**rec, "evidence": {**rec["evidence"], "actual": "forged"}}
        self.assertFalse(validate_recommendation(self.con, {"role":"inbound"}, bad_evidence)[0])
        self.assertFalse(validate_recommendation(self.con, {"role":"shipping"}, rec)[0])
        self.assertFalse(validate_recommendation(self.con, {"role":"inbound"}, {**rec, "suggested_action":"write_po"})[0])
        self.assertFalse(validate_recommendation(self.con, {"role":"inbound"}, {k:v for k,v in rec.items() if k != "evidence"})[0])
        self.assertFalse(validate_recommendation(self.con, {"role":"inbound"}, {**rec, "entity_id":"PO-NO-SUCH"})[0])
        self.assertFalse(validate_recommendation(self.con, {"role":"inbound"}, {**rec, "target_step":"cv4"})[0])

    def test_cv1_den_cv4_va_bao_can_date(self):
        c = self.login("nhap01")
        p1 = self.po(c, self.chl, 100, asn_no="ASN-T1", asn_exp=day(25), need_qc=True)
        p2 = self.po(c, self.dry, 50)
        self.assertEqual(self.val("SELECT priority FROM pos WHERE id=?", (p1,)), "urgent")     # hàng mát = Cờ Đỏ
        self.assertEqual(self.val("SELECT priority FROM pos WHERE id=?", (p2,)), "standard")
        self.assertEqual(c.post(f"/api/pos/{p2}/validate").status_code, 400)                  # thiếu ASN
        self.assertEqual(c.post(f"/api/pos/{p2}/asn", json={"asn_no": "ASN-T2", "asn_exp": "31/12/2099"}).status_code, 400)
        self.assertEqual(c.post(f"/api/pos/{p2}/asn", json={"asn_no": "ASN-T2", "asn_exp": day(300)}).status_code, 200)
        self.assertEqual(c.post(f"/api/pos/{p2}/validate").status_code, 200)

        self.assertEqual(c.post(f"/api/pos/{p1}/validate").status_code, 200)
        slot = {"dock": "N1", "slot_time": "08:30-09:30", "workers": 3}
        self.assertEqual(c.post(f"/api/pos/{p1}/schedule", json=slot).status_code, 200)
        self.assertEqual(c.post(f"/api/pos/{p2}/schedule", json=slot).status_code, 400)        # trùng cửa + giờ
        self.assertEqual(c.post(f"/api/pos/{p1}/area-ready").status_code, 200)
        r = c.post(f"/api/pos/{p1}/arrive", json={"plate": "51D-999.01", "driver": "Tài xế thử"})
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.get_json()["gate_pass"].startswith("GP-"))
        r = c.post(f"/api/pos/{p1}/receive", json={"batch_no": "L-SYN-01", "exp": day(12), "qty": 100})
        self.assertEqual(r.status_code, 200, r.get_json())
        self.assertEqual(self.val("SELECT q_status FROM batches WHERE batch_no='L-SYN-01'"), "quarantine")
        self.assertEqual(self.val("SELECT plan_status FROM pos WHERE id=?", (p1,)), "received")
        # lô cận date: tổ Soạn hàng nhận tin trong kênh của mình
        msgs = self.login("soan01").get("/api/collab/messages?channel=picking").get_json()["messages"]
        self.assertTrue(any("L-SYN-01" in m["body"] for m in msgs))
        self.ledger_ok()

    def test_tu_choi_tai_dock_ca_chuyen_va_mot_phan(self):
        c = self.login("nhap01")
        p1, p2 = self.po(c, self.chl, 80), self.po(c, self.cos, 100)
        r = c.post(f"/api/pos/{p1}/receive", json={"batch_no": "L-F", "exp": day(20), "qty": 80, "measured_temp": 14})
        self.assertEqual(r.status_code, 400)
        self.assertIn("Từ chối tại Dock", r.get_json()["error"])
        n = self.val("SELECT COUNT(*) FROM batches")
        r = c.post(f"/api/pos/{p1}/reject", json={"reason": "Nhiệt độ thùng xe vượt ngưỡng", "measured_temp": 14})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.get_json()["rej_no"], "RTV-001")
        self.assertEqual(self.val("SELECT COUNT(*) FROM batches"), n)                           # không nhập kho
        self.assertEqual(self.val("SELECT status FROM pos WHERE id=?", (p1,)), "rejected")
        self.assertEqual(c.post(f"/api/pos/{p1}/reject", json={"reason": "lần 2"}).status_code, 400)   # đã từ chối rồi
        r = c.post(f"/api/pos/{p2}/receive", json={"batch_no": "L-P", "exp": day(300), "qty": 92, "dmg": 8, "dmg_reason": "móp"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.get_json()["rej_no"], "RTV-002")
        rejs = c.get("/api/pos/rejections").get_json()
        self.assertEqual({x["kind"] for x in rejs}, {"full", "partial"})
        self.ledger_ok()


    def test_sku_qc_trong_danh_muc_bat_buoc_cach_ly(self):
        """Quy định Nhập hàng số 4: SKU có QC = Có thì lô vào khu cách ly, không lên thẳng kệ bán."""
        with self.con:
            self.con.execute("UPDATE products SET qc=1 WHERE id=?", (self.chl,))
        c = self.login("nhap01")
        p1 = self.po(c, self.chl, 20)   # không đánh dấu QC khi tạo
        self.assertEqual(self.val("SELECT need_qc FROM pos WHERE id=?", (p1,)), 1)
        self.assertEqual(c.post(f"/api/pos/{p1}/asn", json={"asn_no": "A1", "need_qc": 0}).status_code, 200)
        self.assertEqual(self.val("SELECT need_qc FROM pos WHERE id=?", (p1,)), 1)   # không tắt được
        self.assertEqual(c.post(f"/api/pos/{p1}/receive", json={"batch_no": "L-QC", "exp": day(20), "qty": 20}).status_code, 200)
        self.assertEqual(self.val("SELECT q_status FROM batches WHERE batch_no='L-QC'"), "quarantine")

    def test_nhan_vao_o_ke_goi_y(self):
        c = self.login("nhap01")
        p1 = self.po(c, self.dry, 30)
        hint = next(o for o in c.get("/api/pos").get_json() if o["id"] == p1)["slot_hint"]
        self.assertTrue(hint and hint["loc"].startswith("DRY-"), hint)
        busy = self.batch(self.dry, "L-CHIEM", 300, 5, "DRY")
        taken = self.con.execute("SELECT zone || '-' || printf('%02d', bin) FROM batches WHERE id=?", (busy,)).fetchone()[0]
        r = c.post(f"/api/pos/{p1}/receive", json={"batch_no": "L-X", "exp": day(300), "qty": 30, "loc": taken})
        self.assertEqual(r.status_code, 400)   # ô đang có lô khác
        self.assertEqual(c.post(f"/api/pos/{p1}/receive", json={"batch_no": "L-X", "exp": day(300), "qty": 30, "loc": "khong-hop-le!"}).status_code, 400)
        free = core.free_bin(self.con, "DRY")
        r = c.post(f"/api/pos/{p1}/receive", json={"batch_no": "L-OK", "exp": day(300), "qty": 30, "loc": f"DRY-{free:02d}"})
        self.assertEqual(r.status_code, 200, r.get_json())
        self.assertEqual(self.val("SELECT bin FROM batches WHERE batch_no='L-OK'"), free)
        self.ledger_ok()


class QuyDinhQuanLyTest(Base):
    """Quy định Quản lý kho: chỉ Quản lý duyệt kiểm kê, đặt bổ sung và xem Tổng quan toàn kho."""
    def test_chi_quan_ly_duyet_kiem_ke_va_dat_bo_sung(self):
        bid = self.batch(self.dry, "L-QL", 300, 20, "DRY")
        s = self.login("luu01")
        self.assertEqual(s.post("/api/storage/counts", json={"batch_id": bid}).status_code, 200)
        cid = self.val("SELECT id FROM cycle_counts WHERE batch_id=?", (bid,))
        s.post(f"/api/storage/counts/{cid}/submit", json={"q_physical": 15})
        self.assertEqual(s.post(f"/api/storage/counts/{cid}/approve", json={"action": "approve"}).status_code, 403)
        self.assertEqual(s.post("/api/pos/reorder", json={"product_id": self.dry, "qty": 50}).status_code, 403)
        self.assertEqual(s.get("/api/dashboard").status_code, 403)
        a = self.login("admin")
        self.assertEqual(a.post(f"/api/storage/counts/{cid}/approve", json={"action": "approve"}).status_code, 200)
        self.assertEqual(a.post("/api/pos/reorder", json={"product_id": self.dry, "qty": 50}).status_code, 200)
        self.ledger_ok()


class StorageTest(Base):
    def test_kiem_ke_chi_cong_tru_phan_lech(self):
        """Hàng soạn trước khi khóa kiểm kê vẫn xuất được trong lúc đếm; duyệt kiểm kê không được ghi đè tồn."""
        bid = self.batch(self.dry, "L-CNT", 300, 50, "DRY")
        sid = self.so(self.login("admin"), self.dry, 10, "Tạp hóa thử B")
        a = self.login("admin")
        self.assertEqual(a.post(f"/api/orders/{sid}/pick").status_code, 200)
        s = self.login("luu01")
        self.assertEqual(s.post("/api/storage/counts", json={"batch_id": bid}).status_code, 200)
        cid = self.val("SELECT id FROM cycle_counts WHERE batch_id=?", (bid,))
        self.assertEqual(s.post(f"/api/inventory/{bid}/adjust", json={"delta": -1}).status_code, 400)   # lô đang khóa
        car = self.val("SELECT plate FROM vehicles WHERE kind='dry' LIMIT 1")
        self.assertEqual(a.post(f"/api/orders/{sid}/ship", json={"plate": car}).status_code, 200)          # xuất 10 trong lúc đếm
        self.assertEqual(self.val("SELECT qty FROM batches WHERE id=?", (bid,)), 40)
        for _ in range(2):   # lệch 3 thùng: lần 1 bắt đếm lại, lần 2 chờ duyệt
            self.assertEqual(s.post(f"/api/storage/counts/{cid}/submit", json={"q_physical": 47}).status_code, 200)
        self.assertEqual(self.val("SELECT status FROM cycle_counts WHERE id=?", (cid,)), "pending_approve")
        self.assertEqual(self.login("admin").post(f"/api/storage/counts/{cid}/approve", json={"action": "approve"}).status_code, 200)
        self.assertEqual(self.val("SELECT qty FROM batches WHERE id=?", (bid,)), 37)   # 40 - 3, không phải 47
        self.assertEqual(self.val("SELECT locked FROM batches WHERE id=?", (bid,)), 0)
        self.ledger_ok()

    def test_dieu_chuyen_hai_dau_va_quality(self):
        bid = self.batch(self.dry, "L-TR", 300, 30, "DRY")
        s = self.login("luu01")
        self.assertEqual(s.post("/api/storage/transfers", json={"batch_id": bid, "to_zone": "FRZ", "to_bin": 1}).status_code, 400)
        to = core.free_bin(self.con, "DRY")
        self.assertEqual(s.post("/api/storage/transfers", json={"batch_id": bid, "to_zone": "DRY", "to_bin": to}).status_code, 200)
        self.assertEqual(self.val("SELECT locked FROM batches WHERE id=?", (bid,)), 1)
        tid = self.val("SELECT id FROM transfers WHERE batch_id=?", (bid,))
        self.assertEqual(s.post(f"/api/storage/transfers/{tid}/confirm", json={"action": "complete"}).status_code, 200)
        self.assertEqual(self.val("SELECT bin FROM batches WHERE id=?", (bid,)), to)
        self.assertEqual(s.post(f"/api/inventory/{bid}/quality", json={"q_status": "lạ"}).status_code, 400)
        self.assertEqual(s.post(f"/api/inventory/{bid}/quality", json={"q_status": "hold"}).status_code, 200)
        av = next(x["av"] for x in core.stock_by_sku(self.con) if x["id"] == self.dry)
        self.assertEqual(av, 0)   # lô Hold không còn khả dụng
        intel = s.get("/api/storage/intel").get_json()
        self.assertIn("demand", intel)
        self.assertEqual(s.post("/api/storage/slot-suggest", json={"product_id": self.dry, "qty": 5}).status_code, 200)
        self.ledger_ok()


class OutboundTest(Base):
    def test_doi_chieu_ghep_chuyen_quet_qr_va_giao(self):
        self.batch(self.dry, "L-OB", 300, 100, "DRY")
        self.batch(self.chl, "L-NEAR", 5, 50, "CHL")   # còn 5/30 ngày = 16% < chuẩn siêu thị 65%
        a = self.login("admin")
        s1, s2 = self.so(a, self.dry, 20, "Siêu thị thử A"), self.so(a, self.dry, 15, "Tạp hóa thử B")
        s3 = self.so(a, self.chl, 10, "Siêu thị thử A")
        self.assertEqual(self.val("SELECT channel FROM sos WHERE id=?", (s1,)), "sieuthi")   # lấy theo danh mục khách
        for sid in (s1, s2, s3):
            self.assertEqual(a.post(f"/api/orders/{sid}/pick").status_code, 200)
        # soạn lại s1: lần soạn cũ (released=1) không được tính vào số đã đóng
        self.assertEqual(a.post(f"/api/orders/{s1}/unpick").status_code, 200)
        self.assertEqual(a.post(f"/api/orders/{s1}/pick").status_code, 200)

        x = self.login("xuat01")
        q = {r["so"]["id"]: r for r in x.get("/api/outbound/board").get_json()["ready_queue"]}
        self.assertTrue(q[s1]["can_approve"], q[s1]["checks"])
        self.assertFalse(q[s3]["checks"]["hsd_ok"])
        self.assertEqual(x.post(f"/api/outbound/orders/{s3}/audit", json={"action": "approve"}).status_code, 400)
        self.assertEqual(x.post(f"/api/outbound/orders/{s3}/audit", json={"action": "return"}).status_code, 200)
        self.assertEqual(self.val("SELECT reserved FROM batches WHERE batch_no='L-NEAR'"), 0)   # trả hàng giữ về lô
        self.assertEqual(self.val("SELECT status FROM sos WHERE id=?", (s3,)), "new")
        for sid in (s1, s2):
            self.assertEqual(x.post(f"/api/outbound/orders/{sid}/audit", json={"action": "approve"}).status_code, 200)

        r = x.post("/api/outbound/consolidate")
        self.assertEqual(r.status_code, 200, r.get_json())
        self.assertEqual(x.post("/api/outbound/consolidate").status_code, 400)   # không còn đơn chờ ghép
        self.assertEqual(x.post("/api/outbound/schedule-docks").status_code, 200)
        tid = self.val("SELECT trip_id FROM sos WHERE id=?", (s1,))
        self.assertEqual(tid, self.val("SELECT trip_id FROM sos WHERE id=?", (s2,)))   # cùng tuyến Q9, cùng hàng khô
        sf = x.post(f"/api/outbound/trips/{tid}/safety-check", json={"simulate_cosmetics": True}).get_json()["plan"]
        self.assertTrue(any("NHIỄM CHÉO" in w["msg"] for w in sf["warnings"]))
        self.assertEqual(x.post(f"/api/outbound/trips/{tid}/start-load").status_code, 200)
        self.assertEqual(x.post(f"/api/outbound/trips/{tid}/scan", json={"code": "SO-NHAM"}).status_code, 400)
        self.assertEqual(x.post(f"/api/outbound/trips/{tid}/scan", json={"code": "x", "qty": "abc"}).status_code, 400)
        self.assertEqual(x.post(f"/api/outbound/trips/{tid}/dispatch").status_code, 400)   # chưa quét đủ 100%
        for sid in (s1, s2):
            no = self.val("SELECT so_no FROM sos WHERE id=?", (sid,))
            self.assertEqual(x.post(f"/api/outbound/trips/{tid}/scan", json={"code": no}).status_code, 200)
        self.assertEqual(x.post(f"/api/outbound/trips/{tid}/dispatch").status_code, 200)
        self.assertEqual(self.val("SELECT status FROM sos WHERE id=?", (s1,)), "shipping")
        self.assertEqual(self.val("SELECT qty FROM batches WHERE batch_no='L-OB'"), 65)
        self.assertEqual(x.post(f"/api/outbound/trips/{tid}/alert", json={"mode": "sim_fault"}).status_code, 200)
        for sid in (s1, s2):
            self.assertEqual(x.post(f"/api/orders/{sid}/deliver", json={"epod_note": "Đã ký"}).status_code, 200)
        self.assertEqual(self.val("SELECT status FROM trips WHERE id=?", (tid,)), "completed")
        self.ledger_ok()

    def test_tao_don_chan_thieu_hang(self):
        a = self.login("admin")
        r = a.post("/api/orders", json={"product_id": self.dry, "qty": 5, "customer": "Khách lạ", "strict_stock": True})
        self.assertEqual(r.status_code, 400)
        self.assertIn("Rule 100%", r.get_json()["error"])


class CollabTest(Base):
    def test_nhat_ky_va_chat_theo_quyen(self):
        n = self.login("nhap01")
        self.po(n, self.dry, 10)   # ghi 1 dòng nhật ký module inbound
        soan = self.login("soan01")
        mods = {x["module"] for x in soan.get("/api/collab/audit").get_json()["items"]}
        self.assertNotIn("inbound", mods)   # soạn hàng không có po.view
        self.assertIn("inbound", {x["module"] for x in self.login("admin").get("/api/collab/audit").get_json()["items"]})
        self.assertEqual(soan.get("/api/dashboard").status_code, 403)   # Tổng quan chỉ Quản lý kho; nhật ký vẫn lọc theo quyền

        x = self.login("xuat01")
        self.assertEqual(x.post("/api/collab/messages", json={"channel": "admin", "body": "Tin riêng cho quản lý"}).status_code, 200)
        self.assertEqual(x.post("/api/collab/messages", json={"body": ""}).status_code, 400)
        self.assertEqual(x.post("/api/collab/messages", json=["sai kiểu"]).status_code, 400)
        seen = lambda c: any(m["body"] == "Tin riêng cho quản lý" for m in c.get("/api/collab/messages").get_json()["messages"])
        self.assertTrue(seen(x))                       # người gửi thấy tin của mình
        self.assertTrue(seen(self.login("admin")))
        self.assertFalse(seen(soan))                   # role khác không đọc kênh Quản lý

    def test_kvis_biet_trong_tam_cua_role(self):
        self.assertIn("Trọng tâm hỗ trợ", agent_system({"name": "Thử", "role": "shipping"}))
        self.assertIn("ghép chuyến", agent_system({"name": "Thử", "role": "shipping"}))


class UploadTest(Base):
    def test_excel_po_va_so(self):
        n = self.login("nhap01")
        f = xlsx([["Sản phẩm", "Số lượng", "Ngày đến", "Mã ASN", "Đơn vị tính", "HSD", "Cần QC"],
                  ["Sữa mát thử Omega", "120", day(2), "ASN-XL01", "thùng", day(28), "Có"],
                  ["SKU-WD", "150", day(2), "", "lốc", "", "Không"]])
        r = n.post("/api/pos/parse", data={"file": (f, "po.xlsx")}, content_type="multipart/form-data")
        self.assertEqual(r.status_code, 200, r.get_json())
        it = r.get_json()["items"]
        self.assertEqual([x["sku"] for x in it], ["SKU-WC", "SKU-WD"])
        self.assertEqual(it[0]["priority"], "urgent")
        self.assertTrue(it[0]["need_qc"] and it[0]["ok"])
        self.assertEqual(it[1]["confidence"], "low")   # thiếu ASN + sai đơn vị tính
        self.batch(self.dry, "L-UP", 300, 100, "DRY")
        f = xlsx([["Khách hàng", "Sản phẩm", "Số lượng", "Hạn giao"], ["Siêu thị thử A", "Bánh quy thử Zeta", "35", day(2)]])
        r = self.login("xuat01").post("/api/outbound/parse", data={"file": (f, "so.xlsx")}, content_type="multipart/form-data")
        self.assertEqual(r.status_code, 200)
        so = r.get_json()["items"][0]
        self.assertEqual((so["sku"], so["channel"], so["ok"]), ("SKU-WD", "sieuthi", True))

    def test_file_hong_va_zip_bomb_bao_400(self):
        n = self.login("nhap01")
        r = n.post("/api/pos/parse", data={"file": (io.BytesIO(b"khong phai zip"), "x.xlsx")}, content_type="multipart/form-data")
        self.assertEqual(r.status_code, 400)
        bad_xml = io.BytesIO()
        with zipfile.ZipFile(bad_xml, "w") as zf:
            zf.writestr("xl/worksheets/sheet1.xml", "<worksheet><sheetData><row>")
        bad_xml.seek(0)
        r = n.post("/api/pos/parse", data={"file": (bad_xml, "x.xlsx")}, content_type="multipart/form-data")
        self.assertEqual(r.status_code, 400)
        bomb = io.BytesIO()   # vài chục KB nén, bung ra 21MB
        with zipfile.ZipFile(bomb, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("xl/worksheets/sheet1.xml", " " * (21 * 1024 * 1024))
        bomb.seek(0)
        r = n.post("/api/pos/parse", data={"file": (bomb, "x.xlsx")}, content_type="multipart/form-data")
        self.assertEqual(r.status_code, 400)
        self.assertIn("quá lớn", r.get_json()["error"])


if __name__ == "__main__":
    unittest.main()
