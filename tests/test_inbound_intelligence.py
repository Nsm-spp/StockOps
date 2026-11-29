import unittest
from datetime import date

from wms.inbound_intelligence import analyze_pos


class InboundAnalysisTest(unittest.TestCase):
    def setUp(self):
        self.po = {"id": 7, "po_no": "PO-007", "status": "pending", "plan_status": "draft",
                   "qty": 10, "recv": 0, "eta": "2026-12-03", "asn_no": None,
                   "asn_exp": None, "dock": None, "slot_time": None}

    def test_reports_missing_fields_with_evidence(self):
        out = analyze_pos([self.po], as_of=date(2026, 12, 1))
        self.assertEqual(out["stats"]["total"], 1)
        self.assertEqual(out["stats"]["missing_asn"], 1)
        self.assertEqual(out["stats"]["missing_expiry"], 1)
        self.assertTrue(all(f["evidence"]["po_id"] == 7 for f in out["findings"]))
        self.assertIn("minimum_expiry_shelf_life", out["policy_unknown"])

    def test_detects_expiry_before_eta_and_invalid_quantity(self):
        po = {**self.po, "asn_no": "ASN-7", "asn_exp": "2026-12-02", "qty": 0}
        out = analyze_pos([po])
        self.assertEqual(out["stats"]["expiry_before_eta"], 1)
        self.assertEqual(out["stats"]["invalid"], 1)

    def test_received_quantity_equals_ordered(self):
        out = analyze_pos([{**self.po, "status": "received", "recv": 10}])
        self.assertEqual(out["stats"]["quantity_mismatch"], 0)

    def test_received_quantity_below_ordered(self):
        out = analyze_pos([{**self.po, "status": "received", "recv": 8}])
        self.assertEqual(out["stats"]["quantity_mismatch"], 1)
        self.assertEqual(out["findings"][0]["actual"], 8)

    def test_received_quantity_above_ordered(self):
        out = analyze_pos([{**self.po, "status": "received", "recv": 12}])
        self.assertEqual(out["stats"]["quantity_mismatch"], 1)
        self.assertEqual(out["findings"][0]["actual"], 12)

    def test_terminal_without_received_qty_and_rejected_are_not_mismatches(self):
        out = analyze_pos([{**self.po, "status": "received", "recv": None},
                           {**self.po, "status": "rejected", "recv": 0}])
        self.assertEqual(out["stats"]["quantity_mismatch"], 0)
        self.assertEqual(out["findings"], [])

    def test_cancelled_po_has_no_applicable_inbound_findings(self):
        for status in ("cancelled", "canceled"):
            with self.subTest(status=status):
                out = analyze_pos([{**self.po, "status": status, "recv": 0}])
                self.assertEqual(out["findings"], [])

    def test_default_zero_received_quantity_is_not_mismatch_before_receiving(self):
        out = analyze_pos([self.po])
        self.assertEqual(out["stats"]["quantity_mismatch"], 0)


if __name__ == "__main__":
    unittest.main()
