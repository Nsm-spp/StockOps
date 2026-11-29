import unittest
from pathlib import Path

from tests.test_workflows import Base


class ProductCvIntegrationTest(Base):
    def test_cv_prefilled_sku_can_be_created_with_barcode(self):
        client = self.login("admin")
        response = client.post("/api/products", json={
            "sku": "SKU-CV-NEW", "name": "Sản phẩm đọc từ camera", "barcode": "8930000000012",
            "storage": "dry", "price": 100000, "safety": 10,
        })
        self.assertEqual(response.status_code, 200, response.get_json())
        product = self.con.execute("SELECT sku,name,barcode FROM products WHERE sku=?", ("SKU-CV-NEW",)).fetchone()
        self.assertEqual(tuple(product), ("SKU-CV-NEW", "Sản phẩm đọc từ camera", "8930000000012"))


class ProductCvUiContractTest(unittest.TestCase):
    def test_cv_entry_is_next_to_add_sku_and_standalone_page_is_removed_from_nav(self):
        products = Path(__file__).parents[1].joinpath("static", "js", "features", "products.js").read_text(encoding="utf-8")
        app = Path(__file__).parents[1].joinpath("static", "js", "app.js").read_text(encoding="utf-8")
        self.assertIn("skuAddFromVision", products)
        self.assertIn("Thêm SKU bằng CV", products)
        self.assertIn("openScanModal", products)
        self.assertNotIn("page as vision", app)
        self.assertNotIn("[products, inbound, vision", app)


if __name__ == "__main__":
    unittest.main()
