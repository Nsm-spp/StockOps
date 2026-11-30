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

    def so(self, c, pid, qty, customer, **kw):
        r = c.post("/api/orders", json={"product_id": pid, "qty": qty, "customer": customer, "due": day(1), **kw})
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
        po1_api = next(o for o in c.get("/api/pos").get_json() if o["id"] == p1)
        self.assertEqual(po1_api["price"], 200000)   # đơn giá cho Phiếu nhập kho Mẫu 01-VT
        for k in ("cat", "barcode", "pack", "dims", "tmin", "tmax", "qc"):
            self.assertIn(k, po1_api)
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
        """Nhóm 1 nhận hàng tại Dock -> lô treo chờ xếp kệ (zone=NULL); Nhóm 2 tinh chỉnh công thức Slotting & chốt ô kệ."""
        busy = self.batch(self.dry, "L-CHIEM", 300, 5, "DRY")
        taken = self.con.execute("SELECT zone || '-' || printf('%02d', bin) FROM batches WHERE id=?", (busy,)).fetchone()[0]

        inb = self.login("nhap01")
        p1 = self.po(inb, self.dry, 30)
        # Nhóm 1 không được truyền loc/zone lúc nhận hàng tại Dock
        self.assertEqual(inb.post(f"/api/pos/{p1}/receive", json={"batch_no": "L-X", "exp": day(300), "qty": 30, "loc": "DRY-01"}).status_code, 400)
        r = inb.post(f"/api/pos/{p1}/receive", json={"batch_no": "L-OK", "exp": day(300), "qty": 30})
        self.assertEqual(r.status_code, 200, r.get_json())
        bid = r.get_json()["batch_id"]
        self.assertEqual((self.val("SELECT zone FROM batches WHERE id=?", (bid,)),
                          self.val("SELECT bin FROM batches WHERE id=?", (bid,))), (None, None))
        # Khi lô đang treo chờ xếp kệ: chưa tính vào tồn khả dụng để soạn hàng (av chỉ có 5 thùng của L-CHIEM)
        av_before = next(x["av"] for x in core.stock_by_sku(self.con) if x["id"] == self.dry)
        self.assertEqual(av_before, 5)
        # Nhóm 1 (inbound) KHÔNG có quyền bố trí lên kệ (403)
        self.assertEqual(inb.post(f"/api/storage/batches/{bid}/putaway", json={"loc": "DRY-10"}).status_code, 403)

        # Nhóm 2 (storage) tinh chỉnh tham số công thức Slotting (vd giới hạn chỉ Tầng 1, ưu tiên tải nặng)
        luu = self.login("luu01")
        tuned = luu.post("/api/storage/slot-suggest", json={
            "product_id": self.dry, "qty": 30, "exp": day(300),
            "params": {"max_level": 1, "heavy_kg": 5, "w_weight": 2.5},
        }).get_json()
        self.assertTrue(tuned["ok"] and len(tuned["suggestions"]) >= 2)
        self.assertTrue(all(s["level"] == 1 for s in tuned["suggestions"]))
        self.assertIn("breakdown", tuned["suggestions"][0])

        # Kiểm tra ràng buộc cứng khi Nhóm 2 chốt vị trí kệ (ô đã bận, sai định dạng, sai vùng nhiệt độ -> 400)
        self.assertEqual(luu.post(f"/api/storage/batches/{bid}/putaway", json={"loc": taken}).status_code, 400)
        self.assertEqual(luu.post(f"/api/storage/batches/{bid}/putaway", json={"loc": "khong-hop-le!"}).status_code, 400)
        self.assertEqual(luu.post(f"/api/storage/batches/{bid}/putaway", json={"loc": "FRZ-01"}).status_code, 400)

        # Nhóm 2 tinh chỉnh chọn phương án thứ 2 thay vì phương án #1 -> thành công, lô lên kệ và mở khả dụng
        custom_choice = tuned["suggestions"][1]
        r_put = luu.post(f"/api/storage/batches/{bid}/putaway", json={
            "loc": custom_choice["loc"], "note": "Tinh chỉnh sang dãy/ô thuận xe nâng",
        })
        self.assertEqual(r_put.status_code, 200, r_put.get_json())
        self.assertEqual(self.val("SELECT bin FROM batches WHERE id=?", (bid,)), custom_choice["bin"])
        # Không cho putaway lần 2 trên lô đã có vị trí kệ
        self.assertEqual(luu.post(f"/api/storage/batches/{bid}/putaway", json={"loc": tuned["suggestions"][0]["loc"]}).status_code, 400)
        av_after = next(x["av"] for x in core.stock_by_sku(self.con) if x["id"] == self.dry)
        self.assertEqual(av_after, 35)
        self.ledger_ok()

    def test_doi_chieu_po_khop_va_lech_chuyen_nhom_2_quyet_dinh(self):
        """Đối chiếu chuẩn PO: khớp 100% -> Nhóm 1 nhận hợp lệ ngay; lệch PO -> cảnh báo treo chờ Nhóm 2 ra quyết định."""
        inb = self.login("nhap01")
        luu = self.login("luu01")
        p_ok = self.po(inb, self.dry, 50)
        p_short = self.po(inb, self.dry, 60, asn_exp=day(180))
        p_rej = self.po(inb, self.cos, 40)

        # TH1: Trùng khớp 100% với PO -> thông báo hợp lệ & tiếp nhận ngay
        r_ok = inb.post(f"/api/pos/{p_ok}/reconcile", json={
            "batch_no": "L-MATCH", "exp": day(200), "qty": 50, "dmg": 0, "actual_uom": "thùng", "sku_ok": True,
        })
        self.assertEqual(r_ok.status_code, 200, r_ok.get_json())
        self.assertTrue(r_ok.get_json()["matched"])
        self.assertEqual(self.val("SELECT status FROM pos WHERE id=?", (p_ok,)), "received")

        # TH2: Giao thiếu + có hàng hỏng + HSD ngắn hơn cam kết ASN -> báo lệch, KHÔNG tự nhập kho, chuyển Nhóm 2
        n_batches = self.val("SELECT COUNT(*) FROM batches")
        r_mis = inb.post(f"/api/pos/{p_short}/reconcile", json={
            "batch_no": "L-SHORT", "exp": day(90), "qty": 48, "dmg": 4, "actual_uom": "thùng",
            "sku_ok": True, "note": "Giao thiếu 12 thùng đạt, có 4 thùng rách",
        })
        self.assertEqual(r_mis.status_code, 200, r_mis.get_json())
        d_mis = r_mis.get_json()
        self.assertFalse(d_mis["matched"])
        self.assertEqual(len(d_mis["mismatches"]), 3)   # thiếu SL + có hàng lỗi + HSD < asn_exp
        self.assertEqual(self.val("SELECT COUNT(*) FROM batches"), n_batches)   # chưa tự nhập vào kho
        self.assertEqual(self.val("SELECT plan_status FROM pos WHERE id=?", (p_short,)), "discrepancy")
        did1 = d_mis["disc_id"]
        # Nhóm 1 (nhap01) không được tự ra quyết định xử lý lệch (403)
        self.assertEqual(inb.post(f"/api/storage/discrepancies/{did1}/resolve", json={"decision": "accept_actual"}).status_code, 403)

        # Nhóm 2 (luu01) thẩm định bảng đối chiếu và quyết định chấp nhận nhập theo thực tế đạt (48 thùng)
        r_res1 = luu.post(f"/api/storage/discrepancies/{did1}/resolve", json={
            "decision": "accept_actual", "final_qty": 48, "note": "Chấp nhận 48 thùng đạt, báo Mua hàng trừ công nợ 12 thùng thiếu",
        })
        self.assertEqual(r_res1.status_code, 200, r_res1.get_json())
        self.assertEqual(self.val("SELECT status, recv FROM pos WHERE id=?", (p_short,)) if False else
                         self.val("SELECT recv FROM pos WHERE id=?", (p_short,)), 48)
        self.assertIsNotNone(r_res1.get_json()["rej_no"])   # tự lập RTV phần 4 thùng lỗi trả tại Dock

        # TH3: Sai đơn vị tính & sai mã -> chuyển Nhóm 2 -> Nhóm 2 quyết định Từ chối toàn bộ trả hàng NCC
        r_mis2 = inb.post(f"/api/pos/{p_rej}/reconcile", json={
            "batch_no": "L-WRONG", "exp": day(200), "qty": 40, "dmg": 0, "actual_uom": "lốc", "sku_ok": False,
        })
        self.assertFalse(r_mis2.get_json()["matched"])
        did2 = r_mis2.get_json()["disc_id"]
        r_res2 = luu.post(f"/api/storage/discrepancies/{did2}/resolve", json={
            "decision": "reject_all", "note": "Giao sai quy cách lốc thay vì thùng và sai SKU",
        })
        self.assertEqual(r_res2.status_code, 200, r_res2.get_json())
        self.assertEqual(self.val("SELECT status FROM pos WHERE id=?", (p_rej,)), "rejected")
        self.ledger_ok()


class QuyDinhQuanLyTest(Base):
    """Quy định phân quyền Kho ↔ Mua hàng: Nhóm 2 chỉ lập Phiếu Yêu cầu Đặt hàng (không tạo PO); Quản lý kho duyệt phiếu chuyển Bộ phận Mua hàng."""
    def test_chi_quan_ly_duyet_kiem_ke_va_phieu_yeu_cau_mua_hang(self):
        bid = self.batch(self.dry, "L-QL", 300, 20, "DRY")
        po_before = self.val("SELECT COUNT(*) FROM pos")
        s = self.login("luu01")
        self.assertEqual(s.post("/api/storage/counts", json={"batch_id": bid}).status_code, 200)
        cid = self.val("SELECT id FROM cycle_counts WHERE batch_id=?", (bid,))
        s.post(f"/api/storage/counts/{cid}/submit", json={"q_physical": 15})
        self.assertEqual(s.post(f"/api/storage/counts/{cid}/approve", json={"action": "approve"}).status_code, 403)
        # Nhóm 2 (Lưu kho) KHÔNG được tự tạo PO; chỉ được lập Phiếu Yêu cầu Đặt hàng gửi Bộ phận Mua hàng
        self.assertEqual(s.post("/api/pos", json={"product_id": self.dry, "qty": 50}).status_code, 403)
        r_pr = s.post("/api/storage/purchase-requests", json={
            "items": [{"product_id": self.dry, "qty": 50, "item_note": "Dưới ROP"}, {"product_id": self.chl, "qty": 30}],
            "needed_date": day(2), "note": "Chuyển Bộ phận Mua hàng lên đơn PO",
        })
        self.assertEqual(r_pr.status_code, 200, r_pr.get_json())
        pr_id = r_pr.get_json()["id"]
        self.assertEqual(r_pr.get_json()["status"], "pending")
        # Lập phiếu yêu cầu đặt hàng KHÔNG tự sinh dòng nào trong bảng pos
        self.assertEqual(self.val("SELECT COUNT(*) FROM pos"), po_before)
        # Nhóm 2 không được tự phê duyệt phiếu yêu cầu đặt hàng hoặc xem Dashboard toàn kho
        self.assertEqual(s.post(f"/api/storage/purchase-requests/{pr_id}/approve", json={"action": "approve"}).status_code, 403)
        self.assertEqual(s.get("/api/dashboard").status_code, 403)

        a = self.login("admin")
        self.assertEqual(a.post(f"/api/storage/counts/{cid}/approve", json={"action": "approve"}).status_code, 200)
        r_app = a.post(f"/api/storage/purchase-requests/{pr_id}/approve", json={"action": "approve", "note": "Đồng ý chuyển Mua hàng"})
        self.assertEqual(r_app.status_code, 200, r_app.get_json())
        self.assertEqual(r_app.get_json()["status"], "approved")
        # Phê duyệt phiếu cũng chỉ xác nhận chứng từ chuyển giao Bộ phận Mua hàng, KHÔNG tự sinh PO trong kho
        self.assertEqual(self.val("SELECT COUNT(*) FROM pos"), po_before)
        prs = s.get("/api/storage/purchase-requests").get_json()["items"]
        self.assertEqual(len(prs), 1)
        self.assertEqual((prs[0]["item_count"], prs[0]["total_qty"], prs[0]["status"]), (2, 80, "approved"))
        self.assertGreater(prs[0]["total_amount"], 0)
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

    def test_quyen_ra_quyet_dinh_nhom_2_tren_ca_5_nghiep_vu(self):
        """Nhóm 2 tinh chỉnh tham số công thức, chỉnh định mức SKU, chọn lô QC, tự kết luận RCA kiểm kê và lập quyết định SLOB/Phiếu hủy 03-HH."""
        b1 = self.batch(self.dry, "L-DEC1", 20, 40, "DRY")
        b2 = self.batch(self.chl, "L-DEC2", -2, 12, "CHL")   # lô hết hạn chờ quyết định hủy
        s = self.login("luu01")

        # 1. Tinh chỉnh tham số phân tích qua GET /api/storage/intel
        intel = s.get("/api/storage/intel?horizon=21&model_override=WMA&min_roi=1.2&rw_exp=40&fast_dio=10").get_json()
        self.assertEqual(intel["capacity"]["applied_params"]["min_roi"], 1.2)
        self.assertEqual(intel["slob"]["applied_params"]["fast_dio"], 10)
        self.assertTrue(all("WMA" in d["model"] or "Ước lượng nền" in d["model"] for d in intel["demand"]))

        # 2. Quyết định điều chỉnh định mức SKU (SS, Lead time, FEFO)
        r_pol = s.post(f"/api/storage/products/{self.dry}/policy", json={"safety": 65, "lead_days": 4, "fefo_days": 30, "note": "Tăng SS mùa cao điểm"})
        self.assertEqual(r_pol.status_code, 200, r_pol.get_json())
        self.assertEqual(self.val("SELECT safety FROM products WHERE id=?", (self.dry,)), 65)
        self.assertEqual(self.val("SELECT lead_days FROM products WHERE id=?", (self.dry,)), 4)

        # 3. Quyết định QC nhiều lô cùng đợt
        self.assertEqual(s.post("/api/inventory/bulk-quality", json={"batch_ids": [b1], "q_status": "hold", "note": "Rà soát cảm quan"}).status_code, 200)
        self.assertEqual(self.val("SELECT q_status FROM batches WHERE id=?", (b1,)), "hold")
        self.assertEqual(s.post("/api/inventory/bulk-quality", json={"batch_ids": [b1], "q_status": "ok", "note": "Đạt chuẩn trở lại"}).status_code, 200)

        # 4. Mở kiểm kê theo lô chọn, xem gợi ý RCA và Nhóm 2 tự chốt kết luận RCA + quyết định trình duyệt
        self.assertEqual(s.post("/api/storage/counts/batch-open", json={"batch_ids": [b1], "note": "Đợt kiểm kê chủ động"}).status_code, 200)
        cid = self.val("SELECT id FROM cycle_counts WHERE batch_id=?", (b1,))
        pv = s.post(f"/api/storage/counts/{cid}/rca-preview", json={"q_physical": 36}).get_json()
        self.assertEqual(pv["variance"], -4)
        self.assertTrue(len(pv["candidates"]) >= 1)
        r_sub = s.post(f"/api/storage/counts/{cid}/submit", json={
            "q_physical": 36, "decision": "submit_approve",
            "confirmed_rca": "Phát hiện 4 thùng rách bao bì đã tách riêng tại kệ", "note": "Đã chụp ảnh đối chứng",
        })
        self.assertEqual(r_sub.status_code, 200, r_sub.get_json())
        self.assertEqual(self.val("SELECT status FROM cycle_counts WHERE id=?", (cid,)), "pending_approve")
        self.assertIn("Phát hiện 4 thùng", self.val("SELECT confirmed_rca FROM cycle_counts WHERE id=?", (cid,)))
        self.assertEqual(self.login("admin").post(f"/api/storage/counts/{cid}/approve", json={"action": "approve"}).status_code, 200)
        self.assertEqual(self.val("SELECT qty FROM batches WHERE id=?", (b1,)), 36)

        # 5. Quyết định xử lý SLOB (đẩy xả FEFO) & Lập Phiếu Hủy Hàng Mẫu 03-HH (chỉ Quản lý kho mới duyệt trừ tồn)
        r_promo = s.post("/api/storage/slob-decisions", json={
            "action_type": "promo_push", "batch_id": b1, "qty": 20, "discount_pct": 25,
            "target_channel": "Kênh tạp hóa (chuẩn ≥40% HSD)", "reason": "Ưu tiên đẩy trước hạn",
        })
        self.assertEqual(r_promo.status_code, 200, r_promo.get_json())
        self.assertEqual(r_promo.get_json()["status"], "applied")

        r_disp = s.post("/api/storage/slob-decisions", json={
            "action_type": "dispose", "batch_id": b2, "qty": 12,
            "cause_tags": "Hết hạn sử dụng", "method": "Tiêu hủy theo quy định", "reason": "Lô sữa mát quá hạn 2 ngày",
        })
        self.assertEqual(r_disp.status_code, 200, r_disp.get_json())
        did = r_disp.get_json()["id"]
        self.assertEqual(r_disp.get_json()["status"], "pending")
        self.assertEqual(self.val("SELECT q_status FROM batches WHERE id=?", (b2,)), "quarantine")
        self.assertEqual(self.val("SELECT qty FROM batches WHERE id=?", (b2,)), 12)   # chưa trừ tồn khi chưa duyệt
        self.assertEqual(s.post(f"/api/storage/slob-decisions/{did}/approve", json={"action": "approve"}).status_code, 403)

        a = self.login("admin")
        self.assertEqual(a.post(f"/api/storage/slob-decisions/{did}/approve", json={"action": "approve"}).status_code, 200)
        self.assertEqual(self.val("SELECT qty FROM batches WHERE id=?", (b2,)), 0)
        self.assertEqual(self.val("SELECT status FROM slob_decisions WHERE id=?", (did,)), "approved")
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

    def test_phieu_huy_gop_03hh_va_phieu_tra_hang_04th(self):
        """Kiểm thử Phiếu Hủy Hàng nhiều dòng (Mẫu 03-HH) và Phiếu Trả Hàng 2 chiều (Mẫu 04-TH: Khách trả / Xuất trả NCC)."""
        b_exp1 = self.batch(self.chl, "L-EXP-A", -3, 6, "CHL")
        b_exp2 = self.batch(self.dry, "L-EXP-B", -1, 4, "DRY")
        b_sup = self.batch(self.cos, "L-SUP-RET", 200, 12, "COS")

        luu = self.login("luu01")
        adm = self.login("admin")
        xuat = self.login("xuat01")
        nhap = self.login("nhap01")
        soan = self.login("soan01")

        # 1. Mẫu 03 - HH: Lập Phiếu Hủy Hàng gộp 2 lô khác nhau trên cùng 1 phiếu PHH-...
        r_phh = luu.post("/api/storage/slob-decisions", json={
            "action_type": "dispose",
            "cause_tags": "Hết hạn sử dụng, Hư hỏng / Bể vỡ",
            "reason": "Gộp 2 lô hết hạn xuất hủy định kỳ",
            "items": [{"batch_id": b_exp1, "qty": 2}, {"batch_id": b_exp2, "qty": 3}],
        })
        self.assertEqual(r_phh.status_code, 200, r_phh.get_json())
        phh = r_phh.get_json()
        self.assertTrue(phh["disp_no"].startswith("PHH-"))
        self.assertEqual(self.val("SELECT COUNT(*) FROM slob_decision_items WHERE dec_id=?", (phh["id"],)), 2)
        self.assertEqual(adm.post(f"/api/storage/slob-decisions/{phh['id']}/approve", json={"action": "approve"}).status_code, 200)
        self.assertEqual(self.val("SELECT qty FROM batches WHERE id=?", (b_exp1,)), 4)
        self.assertEqual(self.val("SELECT qty FROM batches WHERE id=?", (b_exp2,)), 1)

        # 2. Mẫu 04 - TH (customer_in): Khách hàng trả 2 mặt hàng về kho -> tạo lô Hold + treo chờ Nhóm 2 xếp kệ
        self.assertEqual(soan.post("/api/returns", json={}).status_code, 403)   # soạn hàng không có quyền ret.manage
        r_cust = xuat.post("/api/returns", json={
            "return_type": "customer_in",
            "partner_name": "Siêu thị Mini Mart Q7",
            "contact_person": "Lê Hoàng Phúc",
            "orig_doc_no": "PXK-20261129-01",
            "reason": "Khách hoàn trả hàng nguyên kiện còn hạn",
            "items": [
                {"product_id": self.dry, "doc_qty": 4, "actual_qty": 4, "exp": day(180)},
                {"product_id": self.chl, "doc_qty": 3, "actual_qty": 3, "exp": day(25)},
            ],
        })
        self.assertEqual(r_cust.status_code, 200, r_cust.get_json())
        self.assertTrue(r_cust.get_json()["pth_no"].startswith("PTH-"))
        board = xuat.get("/api/outbound/board").get_json()
        self.assertEqual(len(board["returns"]), 1)
        self.assertEqual(board["returns"][0]["total_actual_qty"], 7)

        # Kiểm tra lô khách trả đang ở trạng thái 'hold' và chưa có vị trí kệ (zone=NULL)
        ret_bid = board["returns"][0]["items"][0]["batch_id"]
        self.assertEqual(self.con.execute("SELECT zone, bin, q_status FROM batches WHERE id=?", (ret_bid,)).fetchone()[:], (None, None, "hold"))
        self.assertEqual(luu.post(f"/api/inventory/{ret_bid}/quality", json={"q_status": "ok", "note": "QC hàng hoàn đạt"}).status_code, 200)
        self.assertEqual(luu.post(f"/api/storage/batches/{ret_bid}/putaway", json={}).status_code, 200)

        # 3. Mẫu 04 - TH (supplier_out): Xuất trả lại Nhà cung cấp có gắn lô tồn -> trừ tồn kho chuẩn xác
        r_sup = nhap.post("/api/returns", json={
            "return_type": "supplier_out",
            "partner_name": "NCC Hóa Phẩm Xanh",
            "orig_doc_no": "PO-009",
            "reason": "Xuất trả lô phát hiện lỗi bao bì cho NCC",
            "items": [{"product_id": self.cos, "batch_id": b_sup, "doc_qty": 5, "actual_qty": 5}],
        })
        self.assertEqual(r_sup.status_code, 200, r_sup.get_json())
        self.assertEqual(self.val("SELECT qty FROM batches WHERE id=?", (b_sup,)), 7)
        self.assertEqual(len(nhap.get("/api/returns?type=supplier_out").get_json()), 1)
        self.ledger_ok()


class PickingPackingTest(Base):
    def test_luong_day_du_nhom_3_tu_pick_list_den_ban_dong_goi_a6(self):
        """Kiểm thử API end-to-end Nhóm 3 hợp nhất: Pick List -> quét kệ -> báo sự cố tự mở kiểm kê -> Scan-to-Verify -> đóng gói trừ vật tư."""
        self.batch(self.dry, "L-PK-01", 200, 15, "DRY")
        self.batch(self.dry, "L-PK-02", 250, 20, "DRY")
        sh = self.login("xuat01")
        pk = self.login("soan01")
        s1 = self.so(sh, self.dry, 6, "Cửa hàng A", priority="express", cutoff_slot="12:00")

        # Tạo Pick List Batch & gán Picker
        r = pk.post("/api/picking/lists", json={"so_ids": [s1], "method": "batch", "assignee": "Đặng Thùy Dương"})
        self.assertEqual(r.status_code, 200, r.get_json())
        pl_id = r.get_json()["pick_list_id"]

        board = pk.get("/api/orders").get_json()
        pl = next(x for x in board["pick_lists"] if x["id"] == pl_id)
        stop = pl["stops"][0]

        # Quét nhầm kệ & nhầm SKU -> 400
        self.assertEqual(pk.post(f"/api/picking/lists/{pl_id}/scan-stop", json={
            "pick_id": stop["pick_id"], "bin_code": "SAI-99", "sku_code": stop["sku"], "qty": 1,
        }).status_code, 400)
        self.assertEqual(pk.post(f"/api/picking/lists/{pl_id}/scan-stop", json={
            "pick_id": stop["pick_id"], "bin_code": stop["loc"], "sku_code": "SKU-SAI", "qty": 1,
        }).status_code, 400)

        # Quét đúng kệ + SKU + đủ SL -> tự chuyển waiting_pack
        ok_scan = pk.post(f"/api/picking/lists/{pl_id}/scan-stop", json={
            "pick_id": stop["pick_id"], "bin_code": stop["loc"], "sku_code": stop["sku"], "qty": stop["qty"],
        })
        self.assertEqual(ok_scan.status_code, 200, ok_scan.get_json())
        self.assertEqual(self.val("SELECT pack_status FROM sos WHERE id=?", (s1,)), "waiting_pack")

        # Bàn đóng gói Scan-to-Verify: sai SKU & dư SL đều bị chặn 400
        self.assertEqual(pk.post(f"/api/packing/orders/{s1}/verify", json={"sku_code": "SKU-NHAM", "qty": 1}).status_code, 400)
        self.assertEqual(pk.post(f"/api/packing/orders/{s1}/verify", json={"sku_code": stop["sku"], "qty": 99}).status_code, 400)
        v = pk.post(f"/api/packing/orders/{s1}/verify", json={"sku_code": stop["sku"], "qty": 6})
        self.assertEqual(v.status_code, 200, v.get_json())
        self.assertTrue(v.get_json()["done"])

        # Hoàn tất đóng gói: trừ vật tư & lưu tracking_code
        if not self.con.execute("SELECT 1 FROM pack_materials WHERE code='BOX-S'").fetchone():
            self.con.execute(
                "INSERT INTO pack_materials(code,name,dims,max_kg,for_cold,for_fragile,stock,min_stock) VALUES('BOX-S','Thùng S','20x15x10',10,0,0,50,10)"
            )
            self.con.commit()
        comp = pk.post(f"/api/packing/orders/{s1}/complete", json={
            "material_code": "BOX-S", "weight_kg": 8.5, "tracking_code": "VD-TEST-01",
        })
        self.assertEqual(comp.status_code, 200, comp.get_json())
        self.assertEqual(self.val("SELECT pack_status FROM sos WHERE id=?", (s1,)), "packed")
        self.assertEqual(pk.get("/api/picking/sla").status_code, 200)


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
