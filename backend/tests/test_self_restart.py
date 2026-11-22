import asyncio
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from unittest import IsolatedAsyncioTestCase, TestCase
from unittest.mock import patch

from backend.app import self_restart
from backend.app.agents.base import AgentResult
from backend.app.database import Database
from backend.app.realtime import AgentCoordinator
from backend.tests.helpers import test_settings
from backend.tests.test_realtime import FakeRegistry, RecordingHub, BlockingProvider


class RestartHandoffTests(IsolatedAsyncioTestCase):
    async def test_only_completed_request_restarts_after_reply_is_committed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state = root / ".orbitpane-restart"
            state.mkdir()
            settings = test_settings(root)
            database = Database(settings.database_path)
            database.migrate()
            conversation = database.create_conversation("OrbitPane", tmp, "fake")
            provider = BlockingProvider()
            coordinator = AgentCoordinator(database, FakeRegistry(provider), RecordingHub(), settings)
            snapshots = []

            async def run(request, emit):
                self.assertIn("rebuild-restart.sh", request.prompt)
                Path(request.restart_ticket).mkdir()
                return AgentResult("saved reply", interrupted="cancel me" in request.prompt)

            def restart(ticket):
                Path(ticket).rmdir()
                snapshots.append((database.list_runs()[0]["status"],
                                  database.list_messages(conversation.id)[-1].content))
                return 0

            with (patch.object(self_restart, "PROJECT_ROOT", root),
                  patch.object(self_restart, "STATE_DIR", state),
                  patch.object(provider, "run", side_effect=run),
                  patch.object(self_restart, "restart_backend", side_effect=restart)):
                for prompt in ("restart", "cancel me"):
                    await coordinator.submit(conversation, content=prompt, model=None, provider_id=None)
                    await asyncio.wait_for(coordinator._tasks[conversation.id], timeout=3)
                self.assertEqual(snapshots, [("completed", "saved reply")])
                self.assertEqual(list(state.iterdir()), [])
                self.assertEqual(self_restart.restart_ticket(settings, str(root / "other"), False), "")
                self.assertTrue(self_restart.restart_ticket(settings, str(root.parent), True))


class RebuildScriptTests(TestCase):
    def test_failed_build_preserves_served_dist_and_success_hands_off_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            scripts = root / "scripts"
            scripts.mkdir()
            script = scripts / "rebuild-restart.sh"
            shutil.copy2(self_restart.BUILD_SCRIPT, script)
            dist = root / "frontend" / "dist"
            dist.mkdir(parents=True)
            (dist / "index.html").write_text("old")
            (scripts / "python3").write_text("#!/bin/sh\nexit 0\n")
            (scripts / "npm").write_text(
                '#!/bin/sh\nif [ "$2" = build ]; then\n'
                '  mkdir -p "$5"; echo new > "$5/index.html"; exit "$BUILD_RESULT"\nfi\n'
            )
            for name in ("python3", "npm"):
                (scripts / name).chmod(0o755)
            ticket = "a" * 32
            marker = root / ".orbitpane-restart" / ticket
            env = dict(os.environ, PATH=f"{scripts}:{os.environ['PATH']}", ORBITPANE_RESTART_TICKET=str(marker))
            failed = subprocess.run([script], cwd=root.parent, env=dict(env, BUILD_RESULT="3"), capture_output=True)
            self.assertEqual(failed.returncode, 3)
            self.assertEqual((dist / "index.html").read_text(), "old")
            self.assertFalse(marker.exists())
            subprocess.run([script], cwd=root.parent, env=dict(env, BUILD_RESULT="0"), check=True, capture_output=True)
            self.assertEqual((dist / "index.html").read_text().strip(), "new")
            self.assertTrue(marker.is_dir())
            subprocess.run([script], env=dict(env, BUILD_RESULT="3"), capture_output=True)
            self.assertFalse(marker.exists())
            self.assertEqual((dist / "index.html").read_text().strip(), "new")

    def test_detached_worker_checks_pm2_and_health(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ("pm2", "curl"):
                exe = root / name
                exe.write_text(f'#!/bin/sh\necho "{name} $*"\n')
                exe.chmod(0o755)
            with (patch.object(self_restart, "PROJECT_ROOT", root),
                  patch.object(self_restart, "STATE_DIR", root),
                  patch.dict(os.environ, PATH=f"{root}:{os.environ['PATH']}", ORBITPANE_PORT="8555")):
                marker = root / ("b" * 32)
                marker.mkdir()
                self.assertEqual(self_restart.restart_backend(str(marker)), 0)
                deadline = time.monotonic() + 3
                log = root / "restart.log"
                while "restart exit 0" not in log.read_text() and time.monotonic() < deadline:
                    time.sleep(0.02)
                output = log.read_text()
                self.assertIn("pm2 restart orbitpane-backend --update-env", output)
                self.assertIn("pm2 status orbitpane-backend", output)
                self.assertIn(":8555/api/health", output)
                self.assertIn("restart exit 0", output)
                self.assertFalse(marker.exists())
