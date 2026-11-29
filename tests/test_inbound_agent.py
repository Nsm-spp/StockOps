import json
import unittest
from unittest import mock

from wms.ai import inbound


class InboundToolsTest(unittest.TestCase):
    def setUp(self):
        self.user = {"role": "inbound"}
        self.con = mock.Mock()

    def test_reject_tool_unknown_and_bad_args(self):
        self.assertIn("error", inbound.call_tool(self.con, self.user, "write_po", "{}"))
        self.assertIn("error", inbound.call_tool(self.con, self.user, "get_po_details", "[]"))

    def test_denies_user_without_po_permission(self):
        out = inbound.call_tool(self.con, {"role": "picking"}, "list_pending_pos", "{}")
        self.assertIn("error", out)
        self.con.execute.assert_not_called()

    def test_read_tool_uses_parameterized_query(self):
        row = mock.Mock()
        row.keys.return_value = ["po_no"]
        row.__getitem__ = lambda _, k: "PO-1"
        self.con.execute.return_value.fetchone.return_value = row
        out = inbound.call_tool(self.con, self.user, "get_po_details", json.dumps({"po_no": "PO-1"}))
        self.assertEqual(out["po_no"], "PO-1")
        self.assertEqual(self.con.execute.call_args.args[1], ("PO-1",))

    def test_agent_honors_three_tool_round_limit(self):
        with mock.patch.object(inbound.llm, "ready", return_value=True), \
             mock.patch.object(inbound.llm, "chat", return_value={"calls": [], "text": "x", "model": "m"}) as call:
            inbound.ask(self.con, self.user, "phân tích")
        self.assertEqual(call.call_count, 1)

    def test_reply_is_markdown_and_prompt_requests_structured_explanations(self):
        response = {"calls": [], "text": "## Kết luận\n\n- Có 2 PO cần kiểm tra.", "model": "m"}
        with mock.patch.object(inbound.llm, "ready", return_value=True), \
             mock.patch.object(inbound.llm, "chat", return_value=response) as call:
            result = inbound.ask(self.con, self.user, "Phân tích inbound")
        self.assertEqual(result["format"], "markdown")
        self.assertEqual(result["reply_markdown"], response["text"])
        self.assertEqual(result["reply"], response["text"])
        prompt = call.call_args.args[0][0]["content"]
        self.assertIn("Markdown", prompt)
        self.assertIn("Bằng chứng", prompt)

    def test_tool_calls_stop_at_three_rounds_then_summarize(self):
        tool_call = {"id": "call-1", "type": "function", "function": {"name": "get_inbound_summary", "arguments": "{}"}}
        response = {"calls": [tool_call], "text": "", "model": "m"}
        final = {"calls": [], "text": "Tóm tắt", "model": "m"}
        with mock.patch.object(inbound.llm, "ready", return_value=True), \
             mock.patch.object(inbound.llm, "chat", side_effect=[response, response, response, final]) as call, \
             mock.patch.object(inbound, "call_tool", return_value={"stats": {}, "findings": []}):
            result = inbound.ask(self.con, self.user, "phân tích")
        self.assertEqual(call.call_count, 4)  # ba vòng tool và một lần trả lời cuối không có tool
        self.assertEqual(result["reply"], "Tóm tắt")

    def test_selected_inbound_model_is_used_for_every_llm_call(self):
        response = {"calls": [], "text": "Xong", "model": "qwen/qwen3.5-35b-a3b"}
        with mock.patch.object(inbound.llm, "ready", return_value=True), \
             mock.patch.object(inbound.llm, "chat", return_value=response) as call, \
             mock.patch.object(inbound.llm, "cfg", return_value={"inbound_model": "qwen/qwen3.5-35b-a3b"}):
            inbound.ask(self.con, self.user, "kiểm tra")
        self.assertEqual(call.call_args.kwargs["model"], "qwen/qwen3.5-35b-a3b")


if __name__ == "__main__":
    unittest.main()
