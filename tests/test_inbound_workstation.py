import unittest
from pathlib import Path

from tests.test_workflows import Base, day


class InboundWorkstationTest(Base):
    def test_validating_cv1_advances_session_and_workspace_to_cv2(self):
        client = self.login("nhap01")
        po_id = self.po(client, self.dry, 10, asn_no="ASN-CV1-CV2", asn_exp=day(300))
        before = client.get(f"/api/inbound/workstation/orders/{po_id}").get_json()
        self.assertEqual(before["current_task_id"], "cv1")

        validated = client.post(f"/api/pos/{po_id}/validate")
        self.assertEqual(validated.status_code, 200, validated.get_json())
        session_row = self.con.execute("SELECT current_task_id FROM inbound_work_sessions WHERE po_id=?", (po_id,)).fetchone()
        self.assertEqual(session_row["current_task_id"], "cv2")
        after = client.get(f"/api/inbound/workstation/orders/{po_id}").get_json()

        self.assertEqual(after["current_task_id"], "cv2")
        statuses = {task["task_id"]: task["status"] for task in after["tasks"]}
        self.assertEqual(statuses["cv1"], "COMPLETED")
        self.assertEqual(statuses["cv2"], "IN_PROGRESS")

    def test_queue_workspace_switch_pause_resume_and_draft(self):
        client = self.login("nhap01")
        po_a = self.po(client, self.dry, 10)
        po_b = self.po(client, self.chl, 20)

        queue = client.get("/api/inbound/workstation/queue")
        self.assertEqual(queue.status_code, 200)
        self.assertTrue({po_a, po_b} <= {x["id"] for x in queue.get_json()["items"]})

        a = client.get(f"/api/inbound/workstation/orders/{po_a}").get_json()
        self.assertEqual(a["current_task_id"], "cv1")
        self.assertEqual(a["status"], "PAUSED")

        switched = client.post("/api/inbound/workstation/sessions/switch", json={
            "to_po_id": po_b, "from_po_id": po_a, "current_task_id": "cv1",
            "draft": {"notes": "đã kiểm tra chứng từ"}, "expected_version": a["version"],
        })
        self.assertEqual(switched.status_code, 200, switched.get_json())
        self.assertEqual(switched.get_json()["order"]["id"], po_b)

        saved_a = self.con.execute("SELECT status,draft_json FROM inbound_work_sessions WHERE po_id=?", (po_a,)).fetchone()
        self.assertEqual(saved_a["status"], "PAUSED")
        self.assertIn("đã kiểm tra chứng từ", saved_a["draft_json"])
        self.assertEqual(self.con.execute("SELECT status FROM inbound_work_sessions WHERE po_id=?", (po_b,)).fetchone()[0], "ACTIVE")

        resumed = client.post("/api/inbound/workstation/sessions/switch", json={
            "to_po_id": po_a, "from_po_id": po_b, "expected_version": switched.get_json()["version"],
        })
        self.assertEqual(resumed.status_code, 200, resumed.get_json())
        self.assertEqual(resumed.get_json()["draft"]["notes"], "đã kiểm tra chứng từ")
        self.assertEqual(resumed.get_json()["status"], "ACTIVE")

    def test_stale_draft_and_failed_validation_are_rejected(self):
        client = self.login("nhap01")
        po_id = self.po(client, self.dry, 10)
        session = client.get(f"/api/inbound/workstation/orders/{po_id}").get_json()

        failed = client.post(f"/api/inbound/workstation/sessions/{session['id']}/tasks/cv1/validate")
        self.assertEqual(failed.status_code, 200)
        self.assertFalse(failed.get_json()["valid"])
        self.assertEqual(client.post(f"/api/inbound/workstation/sessions/{session['id']}/tasks/cv1/complete").status_code, 409)

        saved = client.post(f"/api/inbound/workstation/sessions/{session['id']}/draft", json={
            "draft": {"notes": "first"}, "current_task_id": "cv1", "expected_version": session["version"],
        })
        self.assertEqual(saved.status_code, 200)
        stale = client.post(f"/api/inbound/workstation/sessions/{session['id']}/draft", json={
            "draft": {"notes": "stale"}, "current_task_id": "cv1", "expected_version": session["version"],
        })
        self.assertEqual(stale.status_code, 409)

    def test_rewind_clears_downstream_state_but_keeps_po_unreceived(self):
        client = self.login("nhap01")
        po_id = self.po(client, self.dry, 10, asn_no="ASN-REWIND", asn_exp=day(300))
        self.assertEqual(client.post(f"/api/pos/{po_id}/validate").status_code, 200)
        self.assertEqual(client.post(f"/api/pos/{po_id}/schedule", json={
            "dock": "N3", "slot_time": "07:30-08:30", "workers": 2, "est_min": 45,
        }).status_code, 200)
        self.assertEqual(client.post(f"/api/pos/{po_id}/area-ready").status_code, 200)
        rewound = client.post(f"/api/pos/{po_id}/rewind", json={"target_step": "cv2"})
        self.assertEqual(rewound.status_code, 200, rewound.get_json())
        row = self.con.execute("SELECT plan_status,area_ready,gate_pass,status FROM pos WHERE id=?", (po_id,)).fetchone()
        self.assertEqual(row["plan_status"], "validated")
        self.assertEqual(row["area_ready"], 0)
        self.assertIsNone(row["gate_pass"])
        self.assertEqual(row["status"], "pending")


class InboundWorkstationUiContractTest(unittest.TestCase):
    def test_cv1_completion_has_explicit_cv2_transition_feedback(self):
        source = Path(__file__).parents[1].joinpath("static", "js", "features", "inbound.js").read_text(encoding="utf-8")
        self.assertIn("CV1 hoàn tất — chuyển sang CV2: Xếp lịch Dock & Time-slot", source)
        self.assertIn("Quy trình đã chuyển sang CV2 — Dock & Time-slot Allocation", source)
        self.assertIn("await wsLoad(selected)", source)
        self.assertIn('api("/ai/inbound/analysis")', source)
        self.assertIn("Cảnh báo & dự báo Inbound", source)
        self.assertIn("wsRewind", source)

    def test_toolbar_keeps_import_create_and_moves_scan_to_receiving_task(self):
        source = Path(__file__).parents[1].joinpath("static", "js", "features", "inbound.js").read_text(encoding="utf-8")
        toolbar = source.split("const headerActions =", 1)[1].split("const poRejs", 1)[0]
        self.assertIn("poScan()", toolbar)
        self.assertNotIn("poAdd('upload')", toolbar)
        self.assertIn("poAdd('manual')", source)
        self.assertIn("if (task === \"cv4\")", source)
        self.assertIn("onclick=\"poScan()\">Quét nhãn / phiếu nhận", source)

    def test_kvis_has_compact_expanded_and_po_scoped_history_contract(self):
        source = Path(__file__).parents[1].joinpath("static", "js", "features", "inbound.js").read_text(encoding="utf-8")
        self.assertIn("stockops.inbound.kvis.", source)
        self.assertIn("Expand Conversation", source)
        self.assertIn("ws-layout-kvis-expanded", source)
        self.assertIn("history:", source)


if __name__ == "__main__":
    unittest.main()
