"""Chạy: python -m unittest tests.test_ingest   (cổng nhận nhiệt độ từ temp_sim / cảm biến, dùng database tạm)"""
import os
import secrets
import shutil
import tempfile
import unittest

from wms import create_app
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
        os.environ["INGEST_KEY"] = KEY
        con = dbm.db()
        with con:
            lock(con)
            set_password(con, "admin", PW)
        con.close()

    def tearDown(self):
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

    def alerts(self):
        c = self.app.test_client()
        self.assertEqual(c.post("/api/login", json={"user": "admin", "pass": PW}).status_code, 200)
        return [a["key"] for a in c.get("/api/alerts").get_json()["alerts"]]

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

    def test_backfill_khong_dung_vao_zones(self):
        before = self.zone()
        r = self.post({"source": "temp_sim_backfill", "readings": [one(temp=15.0)]})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(self.zone(), before)


if __name__ == "__main__":
    unittest.main()
