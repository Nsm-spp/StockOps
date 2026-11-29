import unittest
from unittest import mock

from tests.test_workflows import Base
from wms.ai import inbound


class KvisInboundIntegrationTest(Base):
    def test_assistant_receives_current_po_context(self):
        client = self.login("nhap01")
        po_id = self.po(client, self.dry, 25)
        po_no = self.con.execute("SELECT po_no FROM pos WHERE id=?", (po_id,)).fetchone()[0]

        with mock.patch("wms.features.inbound.inbound_agent.ask", return_value={
            "reply": "## Kết luận\n\nCần bổ sung ASN.", "reply_markdown": "## Kết luận\n\nCần bổ sung ASN.",
            "format": "markdown", "model": "test", "tools": [],
        }) as ask:
            response = client.post("/api/ai/assistant", json={
                "text": "PO này còn blocker nào?", "po_id": po_id,
            })

        self.assertEqual(response.status_code, 200, response.get_json())
        self.assertEqual(response.get_json()["format"], "markdown")
        self.assertIn("## Kết luận", response.get_json()["reply_markdown"])
        question = ask.call_args.args[2]
        self.assertIn(po_no, question)
        self.assertIn("PO CONTEXT", question)
        self.assertIn("ASN=-", question)

    def test_assistant_rejects_unknown_po_context(self):
        client = self.login("nhap01")
        with mock.patch("wms.features.inbound.inbound_agent.ask") as ask:
            response = client.post("/api/ai/assistant", json={"text": "Phân tích", "po_id": 999999})
        self.assertEqual(response.status_code, 404)
        ask.assert_not_called()


class KvisInboundSafetyTest(unittest.TestCase):
    def test_tool_catalog_has_no_write_capability(self):
        names = {item["function"]["name"] for item in inbound.TOOLS}
        self.assertNotIn("write_po", names)
        self.assertNotIn("update_asn", names)
        self.assertNotIn("complete_receiving", names)

    def test_tool_rejects_malformed_json_without_touching_database(self):
        con = mock.Mock()
        result = inbound.call_tool(con, {"role": "inbound"}, "get_po_details", "not-json")
        self.assertIn("error", result)
        con.execute.assert_not_called()


if __name__ == "__main__":
    unittest.main()
