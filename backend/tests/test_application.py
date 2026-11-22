from __future__ import annotations

import asyncio
import logging
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch

import httpx

from backend.app.application import (
    FILE_SEARCH_CONCURRENCY,
    SHARE_MAX_PER_CONVERSATION,
    ShareTokenLogFilter,
    create_app,
)
from backend.app.security import ShareTokenCipher
from backend.app.agents.base import AgentResult
from backend.tests.helpers import test_settings


class ApplicationTests(IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        settings = test_settings(self.root)
        self.app = create_app(settings)
        self.lifespan = self.app.router.lifespan_context(self.app)
        await self.lifespan.__aenter__()
        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=self.app),
            base_url="http://test",
        )

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        await self.lifespan.__aexit__(None, None, None)
        self.temp_dir.cleanup()

    async def login_headers(self) -> dict[str, str]:
        response = await self.client.post("/api/login", json={"pin": "test-pin"})
        self.assertEqual(response.status_code, 200)
        self.assertIn("orbitpane_session", response.cookies)
        return {}

    async def test_general_quick_create_runs_in_home_and_has_no_project_tools(self):
        url = "/api/conversations"
        payload = {"work_mode": "general"}
        self.assertEqual((await self.client.post(url, json=payload)).status_code, 401)
        await self.login_headers()
        with patch.object(Path, "expanduser", lambda path: self.workspace if str(path) == "~" else path):
            first = await self.client.post(url, json=payload)
            self.assertEqual(first.status_code, 201, first.text)
            general = first.json()
            second = (await self.client.post(url, json=payload)).json()
            self.assertNotEqual(general["name"], second["name"])
            project = (await self.client.post(url, json={"name": "Home project", "path": "~"})).json()
            self.assertEqual((project["work_mode"], project["path"]), ("project", str(self.workspace)))
            self.assertEqual((general["work_mode"], general["path"]), ("general", "~"))
            self.assertEqual(general["permission_mode"], "workspace")
            conv_url = f'{url}/{general["id"]}'
            self.assertEqual((await self.client.put(conv_url, json={"path": str(self.workspace)})).status_code, 422)
            for suffix in ("files", "workspace-diff", "workspace-status"):
                self.assertEqual((await self.client.get(f"{conv_url}/{suffix}")).status_code, 409)
            renamed = await self.client.put(conv_url, json={"name": "Planning"})
            self.assertEqual(renamed.json()["work_mode"], "general")
            provider = self.app.state.providers.get(general["provider"])
            coordinator = self.app.state.coordinator
            conversation = self.app.state.database.get_conversation(general["id"])
            with patch.object(provider, "run", new_callable=AsyncMock, return_value=AgentResult("ok")) as run:
                await coordinator.submit(conversation, content="hello", model=None, provider_id=None)
                await asyncio.wait_for(coordinator._tasks[conversation.id], timeout=2)
            request = run.await_args.args[0]
            self.assertEqual((request.working_directory, request.permission_mode),
                             (str(self.workspace), "workspace"))
            self.assertEqual(self.app.state.database.list_messages(second["id"]), [])

    async def test_general_path_policy_and_project_create_validation(self):
        await self.login_headers()
        with patch.object(Path, "expanduser", lambda path: self.root.parent if str(path) == "~" else path):
            denied = await self.client.post("/api/conversations", json={"work_mode": "general"})
        self.assertEqual(denied.status_code, 400)
        self.assertIn("ORBITPANE_ALLOWED_ROOTS", denied.json()["detail"])
        for payload in ({"work_mode": "general", "path": str(self.workspace)}, {"name": "Project"},
                        {"path": str(self.workspace)}, {"work_mode": "typo"}):
            self.assertEqual((await self.client.post("/api/conversations", json=payload)).status_code, 422)
        self.assertEqual(self.app.state.database.list_conversations(), [])

    async def test_share_preview_is_authenticated_filtered_and_not_published(self):
        database = self.app.state.database
        conversation = database.create_conversation("Preview", str(self.workspace), "antigravity")
        database.add_message(conversation.id, "user", "Review this")
        database.add_message(conversation.id, "agent", "Result", thought="Private execution")
        database.add_message(conversation.id, "system", "Internal metadata")
        url = f"/api/conversations/{conversation.id}/share-preview"
        self.assertEqual((await self.client.get(url)).status_code, 401)
        await self.login_headers()
        response = await self.client.get(url)
        self.assertEqual(response.status_code, 200)
        snapshot = response.json()
        self.assertEqual([item["role"] for item in snapshot["messages"]], ["user", "agent"])
        self.assertNotIn("thought", snapshot["messages"][1])
        self.assertNotIn("path", snapshot)
        self.assertNotIn("token", snapshot)
        detailed = (await self.client.get(url + "?include_thoughts=true")).json()
        self.assertEqual(detailed["messages"][1]["thought"], "Private execution")
        self.assertEqual(database.count_shares(conversation.id), 0)
        database.delete_conversation(conversation.id)
        self.assertEqual((await self.client.get(url)).status_code, 404)

    async def test_workspace_diff_is_authenticated_scoped_and_bounded(self):
        def git(*args):
            subprocess.run(["git", *args], cwd=self.root, check=True, capture_output=True)
        git("init")
        (self.workspace / "file.txt").write_text("before\n")
        (self.root / "outside.txt").write_text("outside before\n")
        git("add", ".")
        git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "initial")
        (self.workspace / "file.txt").write_text("after\n")
        (self.root / "outside.txt").write_text("PRIVATE OUTSIDE CONTENT\n")
        database = self.app.state.database
        conversation = database.create_conversation("Diff", str(self.workspace), "antigravity")
        url = f"/api/conversations/{conversation.id}/workspace-diff"
        self.assertEqual((await self.client.get(url)).status_code, 401)
        await self.login_headers()
        result = await self.client.get(url)
        self.assertEqual(result.status_code, 200, result.text)
        self.assertIn("+after", result.json()["diff"])
        self.assertNotIn("PRIVATE OUTSIDE CONTENT", result.json()["diff"])
        self.assertFalse(result.json()["truncated"])
        (self.workspace / "file.txt").write_text("a new line\n" * 40000)
        result = await self.client.get(url)
        self.assertEqual(result.status_code, 200, result.text)
        self.assertTrue(result.json()["truncated"])
        self.assertLessEqual(len(result.json()["diff"]), 256000)

    async def test_usage_auth_unknown_and_unavailable_provider(self):
        self.assertEqual((await self.client.get('/api/usage')).status_code, 401)
        await self.login_headers()
        unknown = await self.client.get('/api/usage?provider=missing')
        self.assertEqual(unknown.status_code, 404)
        self.assertEqual(unknown.json()['detail'], 'Unknown provider: missing')
        default = (await self.client.get('/api/usage')).json()
        self.assertEqual(default['provider'], 'antigravity')
        self.assertFalse(default['available'])
        self.assertIn('未返回可识别的用量', default['error'])
        disabled = (await self.client.get('/api/usage?provider=codex')).json()
        self.assertEqual(disabled['error'], 'Codex 未启用')
        self.assertEqual(disabled['windows'], [])
        self.assertEqual(set(disabled), set(default))

    async def test_gemini_usage_groups_reach_authenticated_api(self):
        await self.login_headers()
        with patch('backend.app.agents.antigravity.read_antigravity_usage', new_callable=AsyncMock) as read:
            read.return_value = 'Gemini Models\tWeekly Limit Remaining\t76%\t2026-10-24T03:23:45Z\n'
            response = await self.client.get('/api/usage?provider=antigravity')
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertTrue(data['available'])
        self.assertEqual(data['windows'][0]['group'], 'Gemini Models')
        self.assertEqual(data['windows'][0]['remaining_percent'], 76)
        self.assertIsNone(data['plan'])

    async def test_conversation_reorder_is_authenticated_validated_and_persistent(self) -> None:
        database = self.app.state.database
        first = database.create_conversation("First", str(self.workspace), "antigravity")
        second = database.create_conversation("Second", str(self.workspace), "antigravity")
        third = database.create_conversation("Third", str(self.workspace), "antigravity")
        url = "/api/conversations/reorder"
        payload = {"conversation_ids": [first.id, second.id, third.id]}
        self.assertEqual((await self.client.post(url, json=payload)).status_code, 401)
        await self.login_headers()
        response = await self.client.post(url, json=payload)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual([item["id"] for item in response.json()], payload["conversation_ids"])
        self.assertEqual([item["id"] for item in (await self.client.get("/api/conversations")).json()], payload["conversation_ids"])
        for ids, status in (([first.id], 422), ([True, second.id], 422), (["1", second.id], 422),
                            ([0, second.id], 422), ([first.id, first.id], 400), ([first.id, 999999], 400)):
            with self.subTest(ids=ids):
                self.assertEqual((await self.client.post(url, json={"conversation_ids": ids})).status_code, status)
                self.assertEqual([item.id for item in database.list_conversations()], payload["conversation_ids"])

    async def test_history_and_search_pagination_require_auth_and_preserve_legacy_history(self) -> None:
        database = self.app.state.database
        conversation = database.create_conversation("Pages", str(self.workspace), "antigravity")
        for i in range(5):
            database.add_message(conversation.id, "user", f"pagination needle {i}")
        url = f"/api/history/{conversation.id}"
        self.assertEqual((await self.client.get(url + "?limit=2")).status_code, 401)
        self.assertEqual((await self.client.get("/api/search?q=needle&offset=2")).status_code, 401)
        await self.login_headers()
        first = (await self.client.get(url + "?limit=2")).json()
        self.assertEqual(len(first["items"]), 2)
        self.assertTrue(first["has_more"])
        older = (await self.client.get(url, params={"limit": 2, "before_id": first["items"][0]["id"]})).json()
        self.assertLess(older["items"][-1]["id"], first["items"][0]["id"])
        self.assertEqual(len((await self.client.get(url)).json()), 5)
        self.assertEqual((await self.client.get(url + "?limit=2&before_id=3&after_id=1")).status_code, 422)
        search = (await self.client.get("/api/search?q=needle&limit=2&offset=4")).json()
        self.assertEqual(len(search["items"]), 1)
        self.assertFalse(search["has_more"])

    async def test_slow_model_discovery_does_not_stall_the_event_loop(self) -> None:
        """A cold start must not hang behind the agent CLI.

        `/api/models` shells out to discover models, and the client fires it
        alongside the requests that fill the conversation list and the
        transcript. When that probe ran on the event loop it froze the whole
        server for as long as the CLI took — seconds, in production — and those
        siblings timed out with their skeletons still on screen.

        So the assertion is on the event loop itself: a heartbeat running
        alongside the request must keep its cadence.
        """
        headers = await self.login_headers()
        probe_seconds = 0.4

        def slow_probe(_command: str) -> tuple[tuple[str, str], ...]:
            time.sleep(probe_seconds)
            return (("live-model", "Live Model"),)

        worst_lag = 0.0

        async def heartbeat() -> None:
            nonlocal worst_lag
            while True:
                tick = time.monotonic()
                await asyncio.sleep(0.01)
                worst_lag = max(worst_lag, time.monotonic() - tick - 0.01)

        # Empty the caches the way an expired TTL does, so the request has to
        # discover models rather than read what prewarm left behind.
        # First drain startup discovery: an in-flight fallback probe could
        # otherwise refill the cache after we clear it and bypass slow_probe.
        await self.app.state.providers.prewarm()
        for provider in self.app.state.providers._providers.values():
            provider._catalog._models = None

        with patch(
            "backend.app.agents.antigravity.fetch_antigravity_models",
            side_effect=slow_probe,
        ):
            pulse = asyncio.create_task(heartbeat())
            try:
                response = await self.client.get("/api/models", headers=headers)
            finally:
                pulse.cancel()

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(
            [model["id"] for model in response.json()["models"]], ["live-model"]
        )
        self.assertLess(worst_lag, probe_seconds / 2)

    async def test_protected_routes_require_authentication(self) -> None:
        response = await self.client.get("/api/conversations")
        self.assertEqual(response.status_code, 401)

    async def test_create_and_list_conversation(self) -> None:
        headers = await self.login_headers()
        response = await self.client.post(
            "/api/conversations",
            headers=headers,
            json={
                "name": "Test workspace",
                "path": str(self.workspace),
                "provider": "antigravity",
            },
        )
        self.assertEqual(response.status_code, 201, response.text)
        self.assertEqual(response.json()["provider"], "antigravity")
        # Omitting permission_mode must land on the sandboxed option.
        self.assertEqual(response.json()["permission_mode"], "workspace")

        listed = await self.client.get("/api/conversations", headers=headers)
        self.assertEqual(listed.status_code, 200)
        self.assertEqual(len(listed.json()), 1)

    async def test_conversation_permission_mode_can_be_selected_and_updated(self) -> None:
        headers = await self.login_headers()
        created = await self.client.post(
            "/api/conversations",
            headers=headers,
            json={
                "name": "Unrestricted workspace",
                "path": str(self.workspace),
                "provider": "antigravity",
                "permission_mode": "unrestricted",
            },
        )
        self.assertEqual(created.status_code, 201, created.text)
        self.assertEqual(created.json()["permission_mode"], "unrestricted")

        updated = await self.client.put(
            f"/api/conversations/{created.json()['id']}",
            headers=headers,
            json={"permission_mode": "workspace"},
        )
        self.assertEqual(updated.status_code, 200, updated.text)
        self.assertEqual(updated.json()["permission_mode"], "workspace")

        invalid = await self.client.put(
            f"/api/conversations/{created.json()['id']}",
            headers=headers,
            json={"permission_mode": "invalid"},
        )
        self.assertEqual(invalid.status_code, 422)

    async def test_models_endpoint_returns_display_names(self) -> None:
        headers = await self.login_headers()
        response = await self.client.get("/api/models", headers=headers)
        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertEqual(
            payload["models"],
            [{"id": "test-model", "display_name": "Test Model"}],
        )
        self.assertEqual(payload["providers"][0]["tone"], "gemini")

    async def test_message_feedback_round_trip(self) -> None:
        headers = await self.login_headers()
        created = await self.client.post(
            "/api/conversations",
            headers=headers,
            json={"name": "Feedback", "path": str(self.workspace)},
        )
        self.assertEqual(created.status_code, 201, created.text)
        conversation_id = created.json()["id"]
        message_id = self.app.state.database.add_message(
            conversation_id, "agent", "answer"
        )

        rated = await self.client.patch(
            f"/api/conversations/{conversation_id}/messages/{message_id}/feedback",
            headers=headers,
            json={"feedback": "down"},
        )
        self.assertEqual(rated.status_code, 200, rated.text)
        self.assertEqual(rated.json()["feedback"], "down")

        history = await self.client.get(
            f"/api/history/{conversation_id}", headers=headers
        )
        self.assertEqual(history.json()[0]["feedback"], "down")

        invalid = await self.client.patch(
            f"/api/conversations/{conversation_id}/messages/{message_id}/feedback",
            headers=headers,
            json={"feedback": "sideways"},
        )
        self.assertEqual(invalid.status_code, 422)

        missing = await self.client.patch(
            f"/api/conversations/{conversation_id}/messages/{message_id + 999}/feedback",
            headers=headers,
            json={"feedback": "up"},
        )
        self.assertEqual(missing.status_code, 404)

    async def test_workspace_cannot_escape_allowed_root(self) -> None:
        response = await self.client.get(
            "/api/ls",
            headers=await self.login_headers(),
            params={"path": "/"},
        )
        self.assertEqual(response.status_code, 400)

    async def test_conversation_file_search_is_scoped_and_ranked(self) -> None:
        source_dir = self.workspace / "frontend" / "src"
        source_dir.mkdir(parents=True)
        app_file = source_dir / "App.tsx"
        app_file.write_text("export default function App() {}", encoding="utf-8")
        (source_dir / "main.tsx").write_text("", encoding="utf-8")
        ignored_dir = self.workspace / "node_modules" / "app-package"
        ignored_dir.mkdir(parents=True)
        (ignored_dir / "app.js").write_text("", encoding="utf-8")

        headers = await self.login_headers()
        created = await self.client.post(
            "/api/conversations",
            headers=headers,
            json={
                "name": "Search workspace",
                "path": str(self.workspace),
                "provider": "antigravity",
            },
        )
        self.assertEqual(created.status_code, 201, created.text)
        conversation_id = created.json()["id"]

        response = await self.client.get(
            f"/api/conversations/{conversation_id}/files",
            headers=headers,
            params={"q": "app"},
        )
        self.assertEqual(response.status_code, 200, response.text)
        items = response.json()["items"]
        self.assertEqual(items[0]["name"], "App.tsx")
        self.assertEqual(items[0]["path"], str(app_file.resolve()))
        self.assertEqual(items[0]["relative_path"], "frontend/src/App.tsx")
        self.assertFalse(any("node_modules" in item["path"] for item in items))

    async def test_overtaken_file_search_is_not_walked(self) -> None:
        """Typing in the @-picker must not queue the newest query behind stale ones."""
        headers = await self.login_headers()
        created = await self.client.post(
            "/api/conversations",
            headers=headers,
            json={"name": "Big", "path": str(self.workspace), "provider": "antigravity"},
        )
        url = f"/api/conversations/{created.json()['id']}/files"
        release = threading.Event()
        walked: list[str] = []

        def slow_walk(_settings, _workspace, query, _limit):
            walked.append(query)
            release.wait(5)
            return [{"name": query, "path": query, "relative_path": query}], False

        def search(query: str) -> asyncio.Task[httpx.Response]:
            return asyncio.create_task(
                self.client.get(url, headers=headers, params={"q": query})
            )

        with patch(
            "backend.app.application._search_workspace_files", side_effect=slow_walk
        ):
            holders = [search(f"hold-{slot}") for slot in range(FILE_SEARCH_CONCURRENCY)]
            while len(walked) < FILE_SEARCH_CONCURRENCY:
                await asyncio.sleep(0.01)
            # Both queue for a slot; the second overtakes the first.
            overtaken = search("stale")
            await asyncio.sleep(0.05)
            latest = search("latest")
            await asyncio.sleep(0.05)
            release.set()
            responses = await asyncio.gather(*holders, overtaken, latest)

        self.assertTrue(all(response.status_code == 200 for response in responses))
        self.assertNotIn("stale", walked)
        self.assertEqual(responses[-2].json()["items"], [])
        self.assertEqual(
            [item["name"] for item in responses[-1].json()["items"]], ["latest"]
        )

    async def test_task_routes_merge_records_with_the_live_queue(self) -> None:
        headers = await self.login_headers()
        created = await self.client.post(
            "/api/conversations",
            headers=headers,
            json={"name": "Tasks", "path": str(self.workspace), "provider": "antigravity"},
        )
        conversation_id = created.json()["id"]
        database = self.app.state.database
        database.create_run(
            "run-1",
            conversation_id,
            status="completed",
            prompt="hello",
            model="test-model",
            provider="antigravity",
            is_summary=False,
        )

        everything = await self.client.get("/api/tasks", headers=headers)
        scoped = await self.client.get(
            f"/api/conversations/{conversation_id}/tasks", headers=headers
        )
        missing = await self.client.get("/api/conversations/999999/tasks", headers=headers)

        self.assertEqual(everything.status_code, 200, everything.text)
        self.assertEqual([item["run_id"] for item in everything.json()["items"]], ["run-1"])
        self.assertEqual(scoped.status_code, 200, scoped.text)
        self.assertEqual(
            scoped.json(),
            {"items": everything.json()["items"], "queue": [], "running": None},
        )
        self.assertEqual(missing.status_code, 404)

    async def test_conversation_file_search_requires_existing_conversation(self) -> None:
        response = await self.client.get(
            "/api/conversations/999999/files",
            headers=await self.login_headers(),
            params={"q": "app"},
        )
        self.assertEqual(response.status_code, 404)

    async def _shared_conversation(self, **share_options: object) -> tuple[str, dict]:
        """Create a two-message project and publish a snapshot of it."""
        headers = await self.login_headers()
        created = await self.client.post(
            "/api/conversations",
            headers=headers,
            json={
                "name": "Shared workspace",
                "path": str(self.workspace),
                "provider": "antigravity",
            },
        )
        self.assertEqual(created.status_code, 201, created.text)
        conversation_id = int(created.json()["id"])
        database = self.app.state.database
        database.add_message(conversation_id, "user", "第一个问题")
        database.add_message(
            conversation_id,
            "agent",
            "第一个回答",
            thought="internal reasoning about /etc/passwd",
            model="test-model",
        )

        response = await self.client.post(
            f"/api/conversations/{conversation_id}/shares",
            headers=headers,
            json=share_options,
        )
        self.assertEqual(response.status_code, 201, response.text)
        return str(conversation_id), response.json()

    async def test_share_link_is_readable_without_a_session(self) -> None:
        conversation_id, share = await self._shared_conversation()
        self.assertEqual(share["url_path"], f"/s/{share['token']}")
        self.assertEqual(share["message_count"], 2)
        self.assertIsNone(share["expires_at"])

        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=self.app),
            base_url="http://test",
        ) as anonymous:
            # No cookie jar, no PIN: possession of the link is the whole grant.
            response = await anonymous.get(f"/api/shared/{share['token']}")
            self.assertEqual(response.status_code, 200, response.text)
            self.assertIn("noindex", response.headers["X-Robots-Tag"])
            self.assertEqual(response.headers["Referrer-Policy"], "no-referrer")
            self.assertEqual(response.headers["Cache-Control"], "no-store")

        snapshot = response.json()
        self.assertEqual(snapshot["title"], "Shared workspace")
        self.assertEqual(
            [message["content"] for message in snapshot["messages"]],
            ["第一个问题", "第一个回答"],
        )
        # The server's filesystem layout and the agent's reasoning are not part
        # of what was shared.
        self.assertNotIn("path", snapshot)
        self.assertNotIn("thought", snapshot["messages"][1])

        listed = await self.client.get(
            f"/api/conversations/{conversation_id}/shares",
            headers=await self.login_headers(),
        )
        self.assertEqual(listed.status_code, 200)
        items = listed.json()["items"]
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["view_count"], 1)
        # The owner gets the link back as a path, never as a raw token and
        # never as the sealed column it was rebuilt from.
        self.assertEqual(items[0]["url_path"], share["url_path"])
        self.assertNotIn("token", items[0])
        self.assertNotIn("token_cipher", items[0])
        self.assertNotIn("token_hash", items[0])
        self.assertNotIn("snapshot", items[0])

    async def test_an_earlier_link_can_be_copied_again_from_the_owner_list(
        self,
    ) -> None:
        """The creation response is not the only chance to keep the address.

        The panel is where someone goes to find a link they already handed out,
        so the listed `url_path` has to be the same live URL, not a new one.
        """
        conversation_id, first = await self._shared_conversation()
        headers = await self.login_headers()
        second = await self.client.post(
            f"/api/conversations/{conversation_id}/shares", headers=headers, json={}
        )
        self.assertEqual(second.status_code, 201, second.text)

        listed = await self.client.get(
            f"/api/conversations/{conversation_id}/shares", headers=headers
        )
        paths = {item["id"]: item["url_path"] for item in listed.json()["items"]}
        self.assertEqual(paths[first["id"]], f"/s/{first['token']}")
        self.assertEqual(paths[second.json()["id"]], second.json()["url_path"])

        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=self.app),
            base_url="http://test",
        ) as anonymous:
            for path in paths.values():
                relisted = await anonymous.get(
                    f"/api/shared/{path.removeprefix('/s/')}"
                )
                self.assertEqual(relisted.status_code, 200, relisted.text)

    async def test_a_link_stored_before_tokens_were_kept_is_listed_without_one(
        self,
    ) -> None:
        conversation_id, share = await self._shared_conversation()
        with self.app.state.database.connect() as connection:
            connection.execute(
                "UPDATE shares SET token_cipher = NULL WHERE id = ?", (share["id"],)
            )

        headers = await self.login_headers()
        listed = await self.client.get(
            f"/api/conversations/{conversation_id}/shares", headers=headers
        )
        item = listed.json()["items"][0]
        self.assertIsNone(item["url_path"])
        # Unshowable is not unusable: the link still works, and can still be
        # taken back.
        self.assertEqual(
            (await self.client.get(f"/api/shared/{share['token']}")).status_code, 200
        )
        revoked = await self.client.delete(
            f"/api/conversations/{conversation_id}/shares/{item['id']}",
            headers=headers,
        )
        self.assertEqual(revoked.status_code, 200, revoked.text)

    async def test_a_rotated_signing_secret_hides_addresses_but_breaks_nothing(
        self,
    ) -> None:
        conversation_id, share = await self._shared_conversation()
        with self.app.state.database.connect() as connection:
            connection.execute(
                "UPDATE shares SET token_cipher = ? WHERE id = ?",
                (
                    ShareTokenCipher("a-secret-this-app-does-not-have").encrypt(
                        share["token"]
                    ),
                    share["id"],
                ),
            )

        listed = await self.client.get(
            f"/api/conversations/{conversation_id}/shares",
            headers=await self.login_headers(),
        )
        self.assertEqual(listed.status_code, 200, listed.text)
        self.assertIsNone(listed.json()["items"][0]["url_path"])
        self.assertEqual(
            (await self.client.get(f"/api/shared/{share['token']}")).status_code, 200
        )

    async def test_share_snapshot_does_not_follow_later_turns(self) -> None:
        conversation_id, share = await self._shared_conversation()
        self.app.state.database.add_message(
            int(conversation_id), "user", "分享之后才说的话"
        )

        response = await self.client.get(f"/api/shared/{share['token']}")
        self.assertEqual(response.status_code, 200, response.text)
        contents = [message["content"] for message in response.json()["messages"]]
        self.assertNotIn("分享之后才说的话", contents)
        self.assertEqual(len(contents), 2)

    async def test_share_can_opt_into_agent_reasoning(self) -> None:
        _, share = await self._shared_conversation(include_thoughts=True)

        response = await self.client.get(f"/api/shared/{share['token']}")
        self.assertEqual(response.status_code, 200, response.text)
        snapshot = response.json()
        self.assertTrue(snapshot["include_thoughts"])
        self.assertEqual(
            snapshot["messages"][1]["thought"],
            "internal reasoning about /etc/passwd",
        )

    async def test_revoked_share_link_stops_resolving(self) -> None:
        conversation_id, share = await self._shared_conversation()
        headers = await self.login_headers()

        revoked = await self.client.delete(
            f"/api/conversations/{conversation_id}/shares/{share['id']}",
            headers=headers,
        )
        self.assertEqual(revoked.status_code, 200, revoked.text)

        response = await self.client.get(f"/api/shared/{share['token']}")
        self.assertEqual(response.status_code, 404)
        repeated = await self.client.delete(
            f"/api/conversations/{conversation_id}/shares/{share['id']}",
            headers=headers,
        )
        self.assertEqual(repeated.status_code, 404)

    async def test_expired_share_link_is_gone_and_no_longer_stored(self) -> None:
        conversation_id, share = await self._shared_conversation(expires_in_days=1)
        self.assertIsNotNone(share["expires_at"])
        with self.app.state.database.connect() as connection:
            connection.execute(
                "UPDATE shares SET expires_at = ? WHERE id = ?",
                ("2020-01-01T00:00:00.000000Z", share["id"]),
            )

        response = await self.client.get(f"/api/shared/{share['token']}")
        self.assertEqual(response.status_code, 410)

        listed = await self.client.get(
            f"/api/conversations/{conversation_id}/shares",
            headers=await self.login_headers(),
        )
        self.assertEqual(listed.json()["items"], [])

    async def test_share_creation_requires_a_session(self) -> None:
        headers = await self.login_headers()
        created = await self.client.post(
            "/api/conversations",
            headers=headers,
            json={
                "name": "Private workspace",
                "path": str(self.workspace),
                "provider": "antigravity",
            },
        )
        conversation_id = created.json()["id"]
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=self.app),
            base_url="http://test",
        ) as anonymous:
            response = await anonymous.post(
                f"/api/conversations/{conversation_id}/shares", json={}
            )
        self.assertEqual(response.status_code, 401)

    async def test_empty_conversation_cannot_be_shared(self) -> None:
        headers = await self.login_headers()
        created = await self.client.post(
            "/api/conversations",
            headers=headers,
            json={
                "name": "Empty workspace",
                "path": str(self.workspace),
                "provider": "antigravity",
            },
        )
        response = await self.client.post(
            f"/api/conversations/{created.json()['id']}/shares",
            headers=headers,
            json={},
        )
        self.assertEqual(response.status_code, 422)

    async def test_unknown_share_tokens_are_indistinguishable(self) -> None:
        for token in ("not-a-real-token-value-000", "../../etc/passwd", "x"):
            response = await self.client.get(f"/api/shared/{token}")
            self.assertEqual(response.status_code, 404, token)

    async def test_deleting_a_project_takes_its_share_links_with_it(self) -> None:
        conversation_id, share = await self._shared_conversation()
        headers = await self.login_headers()

        deleted = await self.client.delete(
            f"/api/conversations/{conversation_id}", headers=headers
        )
        self.assertEqual(deleted.status_code, 200, deleted.text)

        response = await self.client.get(f"/api/shared/{share['token']}")
        self.assertEqual(response.status_code, 404)
        # Not merely unreachable: the published copy is off the disk.
        database = self.app.state.database
        with database.connect() as connection:
            remaining = connection.execute("SELECT COUNT(*) FROM shares").fetchone()[0]
        self.assertEqual(remaining, 0)

    async def test_clearing_history_takes_its_share_links_with_it(self) -> None:
        conversation_id, share = await self._shared_conversation()
        headers = await self.login_headers()

        cleared = await self.client.delete(
            f"/api/history/{conversation_id}", headers=headers
        )
        self.assertEqual(cleared.status_code, 200, cleared.text)

        response = await self.client.get(f"/api/shared/{share['token']}")
        self.assertEqual(response.status_code, 404)
        listed = await self.client.get(
            f"/api/conversations/{conversation_id}/shares", headers=headers
        )
        self.assertEqual(listed.json()["items"], [])

    async def test_share_links_per_conversation_are_capped(self) -> None:
        conversation_id, _ = await self._shared_conversation()
        headers = await self.login_headers()

        for _ in range(SHARE_MAX_PER_CONVERSATION - 1):
            extra = await self.client.post(
                f"/api/conversations/{conversation_id}/shares", headers=headers, json={}
            )
            self.assertEqual(extra.status_code, 201, extra.text)

        refused = await self.client.post(
            f"/api/conversations/{conversation_id}/shares", headers=headers, json={}
        )
        self.assertEqual(refused.status_code, 409, refused.text)

    def test_share_tokens_are_redacted_from_the_access_log(self) -> None:
        record = logging.LogRecord(
            "uvicorn.access",
            logging.INFO,
            __file__,
            0,
            '%s - "%s %s HTTP/%s" %d',
            ("1.2.3.4", "GET", "/api/shared/s3cr3t-token-value-here", "1.1", 200),
            None,
        )

        self.assertTrue(ShareTokenLogFilter().filter(record))

        self.assertNotIn("s3cr3t", record.getMessage())
        self.assertIn("/api/shared/<redacted>", record.getMessage())

    async def test_security_headers_are_present(self) -> None:
        response = await self.client.get("/api/health")
        self.assertEqual(response.headers["X-Content-Type-Options"], "nosniff")
        self.assertEqual(response.headers["X-Frame-Options"], "DENY")
