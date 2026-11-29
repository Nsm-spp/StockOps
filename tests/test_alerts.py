"""Chạy: python -m unittest tests.test_alerts   (cảnh báo nổi cho admin và lưu kho, dùng database tạm)"""
import os
import re
import secrets
import shutil
import tempfile
import unittest

from wms import create_app
from wms import db as dbm
from wms.db import lock
from wms.users import set_password

PW = secrets.token_urlsafe(12)   # mật khẩu thử, sinh ngẫu nhiên mỗi lần chạy
KEY = re.compile(r"^(temp|cap|soon|signal):[A-Z0-9]+$|^expiry:\S+$|^stock:\S+$")


class TestAlerts(unittest.TestCase):
    def setUp(self):
        self.old, self.tmp = dbm.DB, tempfile.mkdtemp()
        dbm.DB = os.path.join(self.tmp, "test.db")
        self.app = create_app()
        for u in ("admin", "nhap01", "luu01", "soan01", "xuat01"):
            self.sql(lambda con, u=u: set_password(con, u, PW))

    def tearDown(self):
        dbm.DB = self.old
        shutil.rmtree(self.tmp)

    def sql(self, fn):
        con = dbm.db()
        with con:
            lock(con)
            fn(con)
        con.close()

    def get(self, user):
        c = self.app.test_client()
        self.assertEqual(c.post("/api/login", json={"user": user, "pass": PW}).status_code, 200)
        return c.get("/api/alerts")

    def keys(self):
        return [a["key"] for a in self.get("admin").get_json()["alerts"]]

    def test_role_duoc_xem(self):
        for u in ("admin", "luu01"):
            r = self.get(u)
            self.assertEqual(r.status_code, 200, u)
            al = r.get_json()["alerts"]
            self.assertIsInstance(al, list)
            for a in al:
                self.assertEqual(set(a), {"key", "kind", "level", "msg"})

    def test_role_bi_chan(self):
        for u in ("nhap01", "soan01", "xuat01"):
            self.assertEqual(self.get(u).status_code, 403, u)
        self.assertEqual(self.app.test_client().get("/api/alerts").status_code, 401)

    def test_key_dung_dang(self):
        self.sql(lambda con: con.execute("UPDATE zones SET temp=9.5 WHERE code='CHL'"))
        ks = self.keys()
        self.assertTrue(ks)
        for k in ks:
            self.assertRegex(k, KEY)
        self.assertEqual(len(ks), len(set(ks)), "2 cảnh báo trùng key")

    def test_nhiet_do_tu_tat(self):
        self.sql(lambda con: con.execute("UPDATE zones SET temp=9.5 WHERE code='CHL'"))
        self.assertIn("temp:CHL", self.keys())
        self.sql(lambda con: con.execute("UPDATE zones SET temp=4.5 WHERE code='CHL'"))
        self.assertNotIn("temp:CHL", self.keys())


if __name__ == "__main__":
    unittest.main()
