"""Kiểm thử quy trình Soạn hàng & Đóng gói (CV1–CV5) trên database tạm."""
import os
import shutil
import tempfile
import unittest

from wms import create_app
from wms import db as dbm
from wms.core import (complete_packing, create_pick_list, create_so, report_picking_issue,
                      scan_pick_stop, verify_pack_item)


class TestPickingPacking(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.old, cls.tmp = dbm.DB, tempfile.mkdtemp()
        dbm.DB = os.path.join(cls.tmp, "test_pk.db")
        cls.app = create_app()

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)
        dbm.DB = cls.old

    def _make_so(self, con):
        # Tìm sản phẩm đang còn hàng khả dụng để tạo SO test
        p = con.execute(
            """SELECT b.product_id FROM batches b
               WHERE b.exp>=? AND b.qty-b.reserved>=5 AND b.q_status='ok' AND b.locked=0
               ORDER BY b.id LIMIT 1""",
            (dbm.day(),),
        ).fetchone()
        self.assertIsNotNone(p, "Cần có ít nhất 1 lô khả dụng >= 5")
        so_no = create_so(con, p["product_id"], 3, "Khách Test Picking", dbm.day(1), {"channel": "taphoa"})
        return con.execute("SELECT id, qty FROM sos WHERE so_no=?", (so_no,)).fetchone()

    def test_full_picking_packing_flow(self):
        con = dbm.db()
        try:
            with con:
                dbm.lock(con)
                so = self._make_so(con)
                res_pl = create_pick_list(con, [so["id"]], "batch", "Test Picker")
                pl_id = res_pl["pick_list_id"]

                picks = dbm.rows(
                    con,
                    """SELECT k.id, k.qty, b.zone, b.bin, p.sku
                       FROM picks k JOIN batches b ON b.id=k.batch_id
                       JOIN sos s ON s.id=k.so_id JOIN products p ON p.id=s.product_id
                       WHERE k.so_id=? AND k.released=0""",
                    (so["id"],),
                )
                self.assertTrue(len(picks) >= 1)

                # Quét nhầm kệ -> phải báo lỗi
                with self.assertRaises(ValueError):
                    scan_pick_stop(con, pl_id, picks[0]["id"], "WRONG-99", picks[0]["sku"], 1)

                # Quét đúng tất cả chặng
                for pk in picks:
                    scan_pick_stop(con, pl_id, pk["id"], f"{pk['zone']}-{pk['bin']:02d}", pk["sku"], pk["qty"])

                so_after_pick = con.execute("SELECT pack_status FROM sos WHERE id=?", (so["id"],)).fetchone()
                self.assertEqual(so_after_pick["pack_status"], "waiting_pack")

                # Scan-to-Verify sai SKU -> báo lỗi đỏ
                with self.assertRaises(ValueError):
                    verify_pack_item(con, so["id"], "SKU-SAI-999", 1)

                # Scan-to-Verify đúng đủ số lượng
                sku = picks[0]["sku"]
                v = verify_pack_item(con, so["id"], sku, so["qty"])
                self.assertTrue(v["done"])

                # Quét dư -> báo lỗi đỏ
                with self.assertRaises(ValueError):
                    verify_pack_item(con, so["id"], sku, 1)

                # Hoàn tất đóng gói
                mat_before = con.execute("SELECT stock FROM pack_materials WHERE code='BOX-S'").fetchone()["stock"]
                complete_packing(con, so["id"], "BOX-S", 12.5, "TRK-TEST-01")
                mat_after = con.execute("SELECT stock FROM pack_materials WHERE code='BOX-S'").fetchone()["stock"]
                self.assertEqual(mat_after, mat_before - 1)

                so_final = con.execute("SELECT pack_status, tracking_code FROM sos WHERE id=?", (so["id"],)).fetchone()
                self.assertEqual(so_final["pack_status"], "packed")
                self.assertEqual(so_final["tracking_code"], "TRK-TEST-01")
        finally:
            con.close()

    def test_report_issue_reassigns_or_flags(self):
        con = dbm.db()
        try:
            with con:
                dbm.lock(con)
                so = self._make_so(con)
                res_pl = create_pick_list(con, [so["id"]], "single", "Test Picker 2")
                pk = con.execute("SELECT id FROM picks WHERE so_id=? AND released=0 LIMIT 1", (so["id"],)).fetchone()
                out = report_picking_issue(con, res_pl["pick_list_id"], pk["id"], "Hết hàng tại kệ", 0)
                self.assertIn("message", out)
        finally:
            con.close()
