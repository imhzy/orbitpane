"""Handoff of a verified OrbitPane build after its requesting turn is saved."""
from __future__ import annotations

import logging
import os
import subprocess
import sys
import uuid
from pathlib import Path

from .config import PROJECT_ROOT, Settings, load_dotenv

logger = logging.getLogger(__name__)
STATE_DIR = PROJECT_ROOT / ".orbitpane-restart"
BUILD_SCRIPT = PROJECT_ROOT / "scripts" / "rebuild-restart.sh"


def restart_ticket(settings: Settings | None, directory: str, general: bool) -> str:
    cwd = Path(directory)
    if settings is None or not (cwd == PROJECT_ROOT or (general and PROJECT_ROOT.is_relative_to(cwd))):
        return ""
    try:
        if settings.resolve_allowed_path(str(STATE_DIR), must_exist=False) != STATE_DIR:
            return ""
    except ValueError:
        return ""
    return str(STATE_DIR / uuid.uuid4().hex)


# Only this fixed operation runs under the service account. No command, path,
# or environment variable from the agent's request is evaluated by the host.
_RESTART = """
if [ -n "$2" ]; then
    [ -d "$2" ] || exit 0
    rmdir -- "$2"
fi
trap 'printf "\\n%s restart exit %s\\n" "$(date -Is)" "$?"' EXIT
printf '\\n%s restarting orbitpane-backend\\n' "$(date -Is)"
pm2 restart orbitpane-backend --update-env
pm2 status orbitpane-backend
curl --noproxy '*' --fail --silent --show-error --max-time 2 \\
    --retry 25 --retry-delay 1 --retry-all-errors --retry-max-time 35 "$1"
printf '\\nOrbitPane restart healthy\\n'
"""


def restart_backend(ticket: str = "") -> int:
    host = os.getenv("ORBITPANE_HOST", "127.0.0.1")
    host = {"0.0.0.0": "127.0.0.1", "::": "::1"}.get(host, host)
    if ":" in host:
        host = f"[{host}]"
    port = int(os.getenv("ORBITPANE_PORT", "8005"))
    command = ["flock", "--close", str(STATE_DIR / "build.lock"), "/bin/sh", "-ec",
               _RESTART, "orbitpane-restart", f"http://{host}:{port}/api/health", ticket]
    if ticket:
        # PM2 can signal the entire descendant tree. Fork out of that tree
        # before contacting its daemon, including for the post-restart checks.
        command = ["setsid", "--fork", *command]
    log_fd = os.open(STATE_DIR / "restart.log", os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
    with os.fdopen(log_fd, "a") as log:
        result = subprocess.run(
            command,
            cwd=PROJECT_ROOT, start_new_session=True, stdin=subprocess.DEVNULL,
            stdout=log, stderr=subprocess.STDOUT,
        )
        return result.returncode


def finish_restart_request(settings: Settings, ticket: str, completed: bool) -> None:
    # The empty directory is a one-use signal. Its name comes from the host,
    # and rmdir never follows a final symlink or reads an agent payload.
    marker = Path(ticket)
    try:
        if marker.parent != STATE_DIR or settings.resolve_allowed_path(ticket, must_exist=False) != marker:
            raise ValueError("Invalid self-restart request path")
        if not completed:
            try:
                marker.rmdir()
            except FileNotFoundError:
                pass
            return
        if not marker.is_dir():
            return
        for path in (STATE_DIR / "build.lock", STATE_DIR / "restart.log"):
            if settings.resolve_allowed_path(str(path), must_exist=False) != path:
                raise ValueError("Invalid self-restart path")
        if restart_backend(ticket):
            logger.error("Could not launch OrbitPane restart worker")
    except (OSError, ValueError):
        logger.exception("Could not hand off OrbitPane self-restart")


if __name__ == "__main__":
    load_dotenv()
    sys.exit(restart_backend())
