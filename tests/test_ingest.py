"""Chạy: python -m unittest tests.test_ingest   (cổng nhận nhiệt độ từ temp_sim / cảm biến, dùng database tạm)"""
import os
import secrets
import time
import shutil
import tempfile
import unittest

from wms import core, create_app
from wms import db as dbm
from wms.db import lock
from wms.users import set_password

PW = secrets.token_urlsafe(12)    # mật khẩu thử, sinh ngẫu nhiên mỗi lần chạy
KEY = secrets.token_urlsafe(24)   # khóa ingest thử
URL = "/api/ingest/sensor"


def one(zone="CHL", temp=4.6, hum=74.0, **kw):
    return {"sensor_id": f"SHT30-{zone}-01", "zone": zone, "temp": temp, "hum": hum, "ts": "2026-11-29T10:00:00+07:00", **kw}


class TestIngest(unittest.TestCase):
    def setUp(self):
        self.old, self.tmp = dbm.DB, tempfile.mkdtemp()
        self.env = os.environ.get("INGEST_KEY")
        dbm.DB = os.path.join(self.tmp, "test.db")
        self.app = create_app()   # load_dotenv() có thể nạp INGEST_KEY của .env, nên đặt lại sau dòng này
        core.TREND.clear()   # dự báo giữ trong bộ nhớ, không để lần test trước ảnh hưởng
        os.environ["INGEST_KEY"] = KEY
        con = dbm.db()
        with con:
            lock(con)
            set_password(con, "admin", PW)
        con.close()

    def tearDown(self):
        core.TREND.clear()
        dbm.DB = self.old
        shutil.rmtree(self.tmp)
        if self.env is None:
            os.environ.pop("INGEST_KEY", None)
        else:
            os.environ["INGEST_KEY"] = self.env

    def post(self, data, key=KEY, **kw):
        h = {"X-Ingest-Key": key} if key is not None else {}
        return self.app.test_client().post(URL, json=data, headers=h, **kw)

    def zone(self, code="CHL"):
        con = dbm.db()
        z = con.execute("SELECT temp, hum FROM zones WHERE code=?", (code,)).fetchone()
        con.close()
        return z["temp"], z["hum"]

    def full(self):
        c = self.app.test_client()
        self.assertEqual(c.post("/api/login", json={"user": "admin", "pass": PW}).status_code, 200)
        return {a["key"]: a for a in c.get("/api/alerts").get_json()["alerts"]}

    def alerts(self):
        return list(self.full())

    def test_chua_dat_khoa_thi_tat(self):
        os.environ.pop("INGEST_KEY")
        before = self.zone()
        r = self.post({"source": "temp_sim", "readings": [one(temp=12.0)]}, key="")
        self.assertEqual(r.status_code, 403)
        self.assertEqual(self.zone(), before)

    def test_sai_hoac_thieu_khoa(self):
        before = self.zone()
        self.assertEqual(self.post({"readings": [one(temp=12.0)]}, key="sai").status_code, 401)
        self.assertEqual(self.post({"readings": [one(temp=12.0)]}, key=None).status_code, 401)
        self.assertEqual(self.zone(), before)

    def test_ghi_nhiet_do_bat_tat_canh_bao(self):
        r = self.post({"source": "temp_sim", "readings": [one(temp=4.0), one(temp=9.64, hum=80.0), one("FRZ", -21.0, 55.0)]})
        self.assertEqual(r.status_code, 200, r.get_json())
        self.assertEqual(self.zone(), (9.6, 80.0))   # lấy bản ghi cuối của mỗi khu, làm tròn 1 chữ số
        self.assertEqual(self.zone("FRZ"), (-21.0, 55.0))
        self.assertIn("temp:CHL", self.alerts())
        self.assertEqual(self.post({"source": "temp_sim", "readings": [one(temp=4.5)]}).status_code, 200)
        self.assertNotIn("temp:CHL", self.alerts())

    def test_nhan_1_ban_ghi_le(self):
        self.assertEqual(self.post(one("DRY", 26.0, 61.0)).status_code, 200)
        self.assertEqual(self.zone("DRY"), (26.0, 61.0))

    def test_du_lieu_sai_khong_ghi_gi(self):
        before = self.zone()
        bad = [
            {"readings": []},
            {"readings": [one(temp=9.0), one("KHONG_CO")]},
            {"readings": [one(temp=9.0), {"zone": "CHL", "hum": 70}]},
            {"readings": [one(temp="9.0")]},
            {"readings": [one(temp=True)]},
            {"readings": [one(temp=float("nan"))]},
            {"readings": [one(temp=500.0)]},
            {"readings": [one(hum=120.0)]},
            {"readings": [one(temp=9.0)] * 501},
            {"readings": [one(temp=9.0), "x"]},
            {"readings": "x"},
        ]
        for d in bad:
            self.assertEqual(self.post(d).status_code, 400, str(d)[:80])
        self.assertEqual(self.app.test_client().post(URL, data="x", headers={"X-Ingest-Key": KEY}).status_code, 400)
        self.assertEqual(self.zone(), before)

    def test_du_bao_sap_vuot_nguong_tren(self):
        self.assertEqual(self.post({"readings": [one(temp=7.0, rate_c_per_min=0.1)]}).status_code, 200)
        al = self.full()
        self.assertIn("soon:CHL", al)   # (8 - 7) / 0.1 = 10 phút <= 15
        self.assertNotIn("temp:CHL", al)
        self.assertEqual((al["soon:CHL"]["kind"], al["soon:CHL"]["level"]), ("soon", "high"))
        self.assertIn("~10 phút", al["soon:CHL"]["msg"])
        self.assertIn("8°C", al["soon:CHL"]["msg"])

    def test_du_bao_sap_xuong_duoi_nguong(self):
        self.post({"readings": [one(temp=3.0, rate_c_per_min=-0.2)]})   # (3 - 2) / 0.2 = 5 phút
        al = self.full()
        self.assertIn("soon:CHL", al)
        self.assertIn("2°C", al["soon:CHL"]["msg"])

    def test_khong_bao_khi_con_xa_hoac_tang_cham(self):
        self.post({"readings": [one(temp=4.0, rate_c_per_min=0.1)]})    # 40 phút > 15
        self.assertNotIn("soon:CHL", self.alerts())
        self.post({"readings": [one(temp=7.9, rate_c_per_min=0.01)]})   # tăng quá chậm, coi như đứng yên
        self.assertNotIn("soon:CHL", self.alerts())

    def test_vuot_roi_thi_chi_con_canh_bao_do(self):
        self.post({"readings": [one(temp=8.5, rate_c_per_min=0.1)]})
        ks = self.alerts()
        self.assertIn("temp:CHL", ks)
        self.assertNotIn("soon:CHL", ks)

    def test_du_bao_cu_hoac_mat_toc_do_thi_bo(self):
        self.post({"readings": [one(temp=7.0, rate_c_per_min=0.1)]})
        self.assertIn("soon:CHL", self.alerts())
        rate, at = core.TREND["CHL"]
        core.TREND["CHL"] = (rate, at - core.FRESH - 1)   # giả như 61 giây không nhận được gì
        self.assertNotIn("soon:CHL", self.alerts())
        self.post({"readings": [one(temp=7.0, rate_c_per_min=0.1)]})
        self.post({"readings": [one(temp=7.0)]})   # lần gửi sau không có tốc độ -> không còn dự báo
        self.assertNotIn("soon:CHL", self.alerts())

    def test_toc_do_sai_kieu_thi_400(self):
        for v in ("0.1", True, float("inf"), 500.0):
            self.assertEqual(self.post({"readings": [one(temp=7.0, rate_c_per_min=v)]}).status_code, 400, v)
        self.assertNotIn("CHL", core.TREND)

    def test_backfill_khong_dung_vao_zones(self):
        before = self.zone()
        r = self.post({"source": "temp_sim_backfill", "readings": [one(temp=15.0)]})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(self.zone(), before)


if __name__ == "__main__":
    unittest.main()
