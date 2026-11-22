from __future__ import annotations

import asyncio
import codecs
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import time
import uuid
from collections import deque
from pathlib import Path

from ..config import Settings
from .base import (
    AgentEvent,
    ExecutionStep,
    AgentProvider,
    AgentRequest,
    AgentResult,
    EmitEvent,
    ModelCatalog,
    ModelCatalogCache,
    ModelCatalogStore,
    ProviderError,
    empty_output_error,
    humanize_model_id,
)
from .context import build_context
from .process import terminate_process
from .plugins import prepare_antigravity
from .usage import UsageCache, empty_usage
from .antigravity_usage import parse_antigravity_usage, read_antigravity_usage

logger = logging.getLogger(__name__)


def fetch_antigravity_models(command: str = "agy") -> ModelCatalog:
    """Read the (model id, display name) pairs exposed by the Antigravity CLI."""
    try:
        result = subprocess.run(
            [command, "models"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        return ()

    if result.returncode != 0:
        return ()

    models: list[tuple[str, str]] = []
    seen: set[str] = set()
    for line in result.stdout.splitlines():
        # `agy models` prints `<model-id>\t<display name>` on stdout. Status
        # messages go to stderr and any unexpected stdout line is ignored.
        if "\t" not in line:
            continue
        model, label = line.split("\t", 1)
        model = model.strip()
        label = label.strip()
        if model and model not in seen:
            seen.add(model)
            models.append((model, label or humanize_model_id(model)))
    return tuple(models)


class AntigravityProvider(AgentProvider):
    id = "antigravity"
    display_name = "Google Gemini"
    tone = "gemini"
    _COMPLETION_GRACE_SECONDS = 30

    CLI_MODEL_ALIASES = {
        "gemini-3.1-pro-high": "gemini-3.1-pro-low",
    }

    def __init__(self, settings: Settings, store: ModelCatalogStore | None = None):
        self.settings = settings
        self._usage = UsageCache(self.id, self.display_name)
        self._processes: dict[int, asyncio.subprocess.Process] = {}
        self._interrupted: set[int] = set()
        self._catalog = ModelCatalogCache(
            self.id,
            # `agy models` reaches the network, so it only ever runs in a
            # worker thread; until the first probe lands the configured list
            # stands in for it.
            fetch=lambda: fetch_antigravity_models(self.settings.antigravity_command),
            fallback=lambda: self.settings.antigravity_models,
            store=store,
        )

    async def account_usage(self) -> dict[str, object]:
        if not self.available:
            return empty_usage(self.id, self.display_name, "未找到 Antigravity CLI")
        async def fetch():
            return parse_antigravity_usage(await read_antigravity_usage(
                self.settings.antigravity_command, self.settings.antigravity_proxy_url))
        return await self._usage.read(fetch)

    @property
    def models(self) -> tuple[str, ...]:
        return self._catalog.models

    async def ensure_model_catalog(self) -> None:
        await self._catalog.ensure_fresh()

    def model_display_name(self, model: str) -> str:
        return self._catalog.display_name(model)

    @property
    def available(self) -> bool:
        return shutil.which(self.settings.antigravity_command) is not None

    @staticmethod
    def _permission_args(permission_mode: str) -> list[str]:
        if permission_mode == "unrestricted":
            return ["--dangerously-skip-permissions"]
        return ["--sandbox"]

    async def run(self, request: AgentRequest, emit: EmitEvent) -> AgentResult:
        if not self.available:
            raise ProviderError(
                "Antigravity command not found: "
                f"{self.settings.antigravity_command}"
            )
        model = self.validate_model(request.model)
        cli_model = self.CLI_MODEL_ALIASES.get(model, model)
        prompt = self._build_prompt(request)
        log_dir = Path(tempfile.gettempdir()) / "orbitpane"
        log_dir.mkdir(mode=0o700, exist_ok=True)
        log_path = log_dir / f"{request.run_id}.log"

        command = [
            self.settings.antigravity_command,
            "-p",
            prompt,
            "--add-dir",
            request.working_directory,
            "--model",
            cli_model,
            "--print-timeout",
            "24h",
            "--log-file",
            str(log_path),
        ]
        command.extend(self._permission_args(request.permission_mode))

        environment = os.environ.copy()
        for key in tuple(environment):
            if key.startswith("ANTIGRAVITY_"):
                environment.pop(key, None)
        if self.settings.antigravity_proxy_url:
            for key in ("http_proxy", "https_proxy", "all_proxy"):
                environment[key] = self.settings.antigravity_proxy_url
        environment["PYTHONUNBUFFERED"] = "1"
        environment["ORBITPANE_RESTART_TICKET"] = request.restart_ticket
        environment.update(await prepare_antigravity(self.settings, request))

        logger.debug("Starting Antigravity for project %s", request.conversation_id)

        process = await asyncio.create_subprocess_exec(
            *command,
            cwd=request.working_directory,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=environment,
            start_new_session=True,
        )
        self._processes[request.conversation_id] = process
        stderr_lines: deque[str] = deque(maxlen=200)
        thoughts: list[str] = []
        completion_event = asyncio.Event()
        completed_responses: list[str] = []
        pending_tasks: set[str] = set()
        stderr_task = asyncio.create_task(self._read_stderr(process, stderr_lines))
        transcript_task = asyncio.create_task(
            self._follow_transcript(
                log_path,
                emit,
                thoughts,
                completion_event,
                completed_responses,
                pending_tasks,
            )
        )
        log_task = asyncio.create_task(self._follow_log(log_path, emit))
        content_parts: list[str] = []
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        stopped_after_completion = False
        read_task: asyncio.Task[bytes] | None = None

        try:
            assert process.stdout is not None
            read_task = asyncio.create_task(process.stdout.read(1024))
            completion_started_at: float | None = None
            while True:
                if completion_event.is_set():
                    if completion_started_at is None:
                        completion_started_at = time.monotonic()
                else:
                    completion_started_at = None

                wait_timeout = 1.0
                if completion_started_at is not None:
                    remaining = self._COMPLETION_GRACE_SECONDS - (
                        time.monotonic() - completion_started_at
                    )
                    if remaining <= 0:
                        logger.warning(
                            "Antigravity process remained open %ds after model completion for "
                            "conversation %s; terminating process tree",
                            self._COMPLETION_GRACE_SECONDS,
                            request.conversation_id,
                        )
                        stopped_after_completion = True
                        await terminate_process(process)
                        break
                    wait_timeout = min(wait_timeout, remaining)

                assert read_task is not None
                done, _ = await asyncio.wait(
                    (read_task,),
                    timeout=wait_timeout,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if read_task not in done:
                    continue

                chunk_bytes = read_task.result()
                read_task = None
                if not chunk_bytes:
                    break
                chunk = decoder.decode(chunk_bytes, final=False)
                if chunk:
                    content_parts.append(chunk)
                    await emit(AgentEvent("token", chunk))
                read_task = asyncio.create_task(process.stdout.read(1024))

            if read_task is not None and not read_task.done():
                read_task.cancel()
                await asyncio.gather(read_task, return_exceptions=True)
                read_task = None

            final_chunk = decoder.decode(b"", final=True)
            if final_chunk:
                content_parts.append(final_chunk)
                await emit(AgentEvent("token", final_chunk))

            return_code = await process.wait()
            await stderr_task
            interrupted = request.conversation_id in self._interrupted
            if pending_tasks and not interrupted:
                raise ProviderError("Gemini 在后台查询完成前退出，请重新发送消息继续任务。")
            if (
                return_code != 0
                and not interrupted
                and not stopped_after_completion
            ):
                detail = "".join(stderr_lines).strip()
                raise ProviderError(
                    f"Antigravity exited with code {return_code}"
                    + (f": {detail}" if detail else "")
                )
            if interrupted:
                marker = "\n\n*[Generation interrupted by user]*"
                content_parts.append(marker)
                await emit(AgentEvent("token", marker))

            final_content = "".join(content_parts)
            if (
                not final_content.strip()
                and completed_responses
                and not interrupted
            ):
                final_content = completed_responses[-1]
                await emit(AgentEvent("token", final_content))
            if not final_content.strip() and not interrupted:
                # Exit code 0 with nothing on stdout: the reason is on stderr
                # and nowhere else, so it has to be read here rather than
                # guessed at from the empty result.
                raise empty_output_error(
                    "Antigravity",
                    "".join(stderr_lines),
                    request.permission_mode,
                )

            return AgentResult(
                content=final_content,
                thought="".join(thoughts),
                interrupted=interrupted,
            )
        finally:
            if read_task is not None and not read_task.done():
                read_task.cancel()
                await asyncio.gather(read_task, return_exceptions=True)
            transcript_task.cancel()
            await asyncio.gather(transcript_task, return_exceptions=True)
            log_task.cancel()
            await asyncio.gather(log_task, return_exceptions=True)
            if process.returncode is None:
                await terminate_process(process)
            if not stderr_task.done():
                stderr_task.cancel()
            await asyncio.gather(stderr_task, return_exceptions=True)
            self._processes.pop(request.conversation_id, None)
            self._interrupted.discard(request.conversation_id)
            log_path.unlink(missing_ok=True)

    async def interrupt(self, conversation_id: int) -> None:
        self._interrupted.add(conversation_id)
        await terminate_process(self._processes.get(conversation_id))

    def _build_prompt(self, request: AgentRequest) -> str:
        return build_context(request, self.settings.history_max_chars)

    @staticmethod
    async def _read_stderr(
        process: asyncio.subprocess.Process, lines: deque[str]
    ) -> None:
        assert process.stderr is not None
        while line := await process.stderr.readline():
            lines.append(line.decode("utf-8", errors="replace"))

    @staticmethod
    def _update_background_tasks(data: dict, pending: set[str]) -> None:
        """Read CLI task lifecycle envelopes, not the model's waiting prose.

        A manage_task result can be DONE while the task it describes is still
        RUNNING. Only its inner status (or the system completion notification)
        closes the background task.
        """
        content = data.get("content", "")
        if data.get("type") == "GENERIC":
            started = re.search(
                r"^Tool is running as a background task with task id: (\S+)",
                content, re.MULTILINE,
            )
            if started:
                pending.add(started[1])
            status = re.search(r"^Task: (\S+)\r?\nStatus: (\w+)", content, re.MULTILINE)
            if status:
                if status[2] == "RUNNING":
                    pending.add(status[1])
                elif status[2] in {"DONE", "COMPLETED", "FAILED", "ERROR", "CANCELED", "CANCELLED"}:
                    pending.discard(status[1])
        elif data.get("type") == "SYSTEM_MESSAGE" and data.get("source") == "SYSTEM":
            for finished in re.finditer(
                r'content=Task id "([^"\n]+)" (?:finished|was canceled|was cancelled|failed) with result:',
                content,
            ):
                pending.discard(finished[1])

    @staticmethod
    async def _follow_transcript(
        log_path: Path, emit: EmitEvent, thoughts: list[str],
        completion_event: asyncio.Event | None = None,
        completed_responses: list[str] | None = None,
        pending_tasks: set[str] | None = None,
    ) -> None:
        deadline = time.monotonic() + 30
        while not log_path.exists() and time.monotonic() < deadline:
            await asyncio.sleep(0.1)
        if not log_path.exists():
            return

        transcript_path: Path | None = None
        while time.monotonic() < deadline and transcript_path is None:
            with log_path.open("r", encoding="utf-8", errors="replace") as stream:
                for line in stream:
                    if "Streaming conversation " in line:
                        conversation_uuid = line.split("Streaming conversation ", 1)[1].strip()
                        transcript_path = (
                            Path.home()
                            / ".gemini/antigravity-cli/brain"
                            / conversation_uuid
                            / ".system_generated/logs/transcript_full.jsonl"
                        )
                        break
            await asyncio.sleep(0.15)
        if transcript_path is None:
            return

        while not transcript_path.exists() and time.monotonic() < deadline:
            await asyncio.sleep(0.1)
        if not transcript_path.exists():
            return

        await emit(AgentEvent("session", conversation_uuid))
        pending_tasks = pending_tasks if pending_tasks is not None else set()
        with transcript_path.open("r", encoding="utf-8", errors="replace") as stream:
            partial_line = ""
            while True:
                line = stream.readline()
                if not line:
                    await asyncio.sleep(0.15)
                    continue
                partial_line += line
                if not partial_line.endswith("\n"):
                    continue
                line, partial_line = partial_line, ""
                try:
                    data = json.loads(line)
                except json.JSONDecodeError:
                    continue
                pending_before = set(pending_tasks)
                AntigravityProvider._update_background_tasks(data, pending_tasks)
                # A task ending only wakes the model. Wait for a NEW final
                # response, never reuse the earlier "I am waiting" response.
                if pending_tasks or pending_tasks != pending_before or data.get("type") == "SYSTEM_MESSAGE":
                    if completion_event is not None:
                        completion_event.clear()
                    if completed_responses is not None:
                        completed_responses.clear()
                if data.get("type") != "PLANNER_RESPONSE":
                    continue
                formatted: list[str] = []
                for tool_call in data.get("tool_calls", []):
                    name = tool_call.get("name", "tool")
                    args = json.dumps(
                        tool_call.get("args", {}),
                        ensure_ascii=False,
                        separators=(",", ":"),
                    )
                    formatted.append(f"\n\n● **{name}**({args[:500]})\n")
                    await emit(AgentEvent("step", step=ExecutionStep(
                        uuid.uuid4().hex, "tool", str(name), "unknown", args[:16000])))
                if thinking := data.get("thinking"):
                    await emit(AgentEvent("step", step=ExecutionStep(
                        uuid.uuid4().hex, "thought", "思考分析", "completed", str(thinking)[:16000])))
                    formatted.append(f"\n▸ *Thought*:\n{thinking}\n")
                text = "".join(formatted)
                if text:
                    thoughts.append(text)
                    await emit(AgentEvent("thought", text))
                if completion_event is not None:
                    has_tool_calls = bool(data.get("tool_calls"))
                    completed_content = data.get("content", "").strip()
                    if (
                        data.get("status") == "DONE"
                        and completed_content
                        and not has_tool_calls
                        and not pending_tasks
                    ):
                        if completed_responses is not None:
                            completed_responses.append(completed_content)
                        completion_event.set()
                    elif has_tool_calls:
                        completion_event.clear()
                        if completed_responses is not None:
                            completed_responses.clear()

    @staticmethod
    async def _follow_log(log_path: Path, emit: EmitEvent) -> None:
        deadline = time.monotonic() + 30
        while not log_path.exists() and time.monotonic() < deadline:
            await asyncio.sleep(0.1)
        if not log_path.exists():
            return

        is_retrying = False
        try:
            with log_path.open("r", encoding="utf-8", errors="replace") as stream:
                while True:
                    line = stream.readline()
                    if not line:
                        await asyncio.sleep(0.25)
                        continue

                    if "retrying in " in line:
                        retry_match = re.search(r"retrying in ([0-9\.]+[a-z]*)", line)
                        retry_delay = retry_match.group(1) if retry_match else "数秒"
                        if "503" in line or "No capacity" in line:
                            msg = f"模型服务繁忙 (503)，正在自动重试（等待 {retry_delay}）..."
                        elif "429" in line or "ResourceExhausted" in line:
                            msg = f"模型调用频率超限 (429)，正在自动重试（等待 {retry_delay}）..."
                        else:
                            msg = f"模型接口暂时不可用，正在自动重试（等待 {retry_delay}）..."
                        is_retrying = True
                        await emit(AgentEvent("status", msg))
                    elif is_retrying and (
                        "streamGenerateContent" in line
                        or "Starting conversation" in line
                    ):
                        is_retrying = False
                        await emit(AgentEvent("status", ""))
        except asyncio.CancelledError:
            return
