"""Kiểm thử tính năng Computer Vision nhận diện mã SKU."""
import json
import os
import secrets
import shutil
import tempfile
import unittest
from unittest.mock import patch

from wms import create_app
from wms import db as dbm
from wms.ai.llm import LLMError
from wms.users import set_password

PW = secrets.token_urlsafe(12)
TINY_JPEG = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA="


class TestVision(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.old, cls.tmp = dbm.DB, tempfile.mkdtemp()
        dbm.DB = os.path.join(cls.tmp, "test.db")
        cls.app = create_app()
        con = dbm.db()
        with con:
            set_password(con, "admin", PW)
        con.close()

    @classmethod
    def tearDownClass(cls):
        dbm.DB = cls.old
        shutil.rmtree(cls.tmp)

    def _client(self):
        c = self.app.test_client()
        r = c.post("/api/login", json={"user": "admin", "pass": PW})
        self.assertEqual(r.status_code, 200)
        return c

    def test_chua_dang_nhap_bi_chan(self):
        c = self.app.test_client()
        self.assertEqual(c.get("/api/vision/status").status_code, 401)
        self.assertEqual(c.post("/api/vision/scan", json={"image": TINY_JPEG}).status_code, 401)

    def test_status_khong_lo_key(self):
        c = self._client()
        r = c.get("/api/vision/status")
        self.assertEqual(r.status_code, 200)
        d = r.get_json()
        self.assertIn("ready", d)
        self.assertIn("model", d)
        self.assertNotIn("key", d)

    def test_kiem_tra_dau_vao_anh(self):
        c = self._client()
        self.assertEqual(c.post("/api/vision/scan", json={}).status_code, 400)
        self.assertEqual(c.post("/api/vision/scan", json={"image": "not-an-image"}).status_code, 400)
        self.assertEqual(c.post("/api/vision/scan", json={"image": "data:image/jpeg;base64,!!!"}).status_code, 400)

    def test_nhan_dien_theo_sku(self):
        c = self._client()
        fake = json.dumps({
            "sku": "sku-001",
            "barcode": None,
            "product_name": "Dalatmilk",
            "batch_no": "L2611",
            "exp": "2026-12-30",
            "po_no": "PO-2026-089",
            "qty": "50",
            "confidence": "high",
            "raw_text": "SKU-001 Dalatmilk 1L",
        })
        with patch("wms.features.vision.chat", return_value={"text": fake, "calls": [], "model": "vision-test", "usage": {}}):
            r = c.post("/api/vision/scan", json={"image": TINY_JPEG})
        self.assertEqual(r.status_code, 200)
        d = r.get_json()
        self.assertTrue(d["ok"])
        self.assertEqual(d["match_type"], "sku")
        self.assertEqual(d["product"]["sku"], "SKU-001")
        self.assertEqual(d["extracted"]["batch_no"], "L2611")
        self.assertEqual(d["extracted"]["po_no"], "PO-2026-089")
        self.assertEqual(d["extracted"]["qty"], 50)

    def test_nhan_dien_theo_barcode(self):
        c = self._client()
        fake = f"```json\n{json.dumps({'sku': None, 'barcode': '8935217401012', 'product_name': None, 'batch_no': None, 'exp': None, 'confidence': 'high', 'raw_text': '8935217401012'})}\n```"
        with patch("wms.features.vision.chat", return_value={"text": fake, "calls": [], "model": "vision-test", "usage": {}}):
            r = c.post("/api/vision/scan", json={"image": TINY_JPEG})
        self.assertEqual(r.status_code, 200)
        d = r.get_json()
        self.assertEqual(d["match_type"], "barcode")
        self.assertEqual(d["product"]["sku"], "SKU-001")

    def test_nhan_dien_theo_ten_gan_dung(self):
        c = self._client()
        fake = json.dumps({
            "sku": None,
            "barcode": None,
            "product_name": "Hảo Hảo Tôm Chua Cay",
            "batch_no": None,
            "exp": None,
            "confidence": "medium",
            "raw_text": "Mì ăn liền Hảo Hảo Tôm Chua Cay",
        })
        with patch("wms.features.vision.chat", return_value={"text": fake, "calls": [], "model": "vision-test", "usage": {}}):
            r = c.post("/api/vision/scan", json={"image": TINY_JPEG})
        self.assertEqual(r.status_code, 200)
        d = r.get_json()
        self.assertEqual(d["match_type"], "name")
        self.assertEqual(d["product"]["sku"], "SKU-021")

    def test_xu_ly_loi_llm(self):
        c = self._client()
        with patch("wms.features.vision.chat", side_effect=LLMError("Lỗi giả lập")):
            r = c.post("/api/vision/scan", json={"image": TINY_JPEG})
        self.assertEqual(r.status_code, 502)
        with patch("wms.features.vision.chat", return_value={"text": "không phải json", "calls": [], "model": "vision-test", "usage": {}}):
            r2 = c.post("/api/vision/scan", json={"image": TINY_JPEG})
        self.assertEqual(r2.status_code, 502)


if __name__ == "__main__":
    unittest.main()
