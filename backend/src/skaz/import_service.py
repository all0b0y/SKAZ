"""Import jobs: upload, poll, settle — one asyncio task per imported file.

The provider owns the work; this service owns only the bookkeeping around it.
Three properties are deliberate:

* **Submission intent precedes the paid request.** A crash before saving the
  returned job ID is ambiguous; it blocks blind resubmission. Known IDs resume
  only after an explicit Retry, never on application startup.
* **A transport failure is not a failed import.**  The job keeps running on the
  provider's side, so the poller waits and retries; only the provider itself can
  declare the transcription failed.  Nothing is ever re-created automatically:
  a new job costs money and needs the user to ask for it.
* **Cancellation tells the truth.**  Deleting a job that already completed is
  impossible, so a lost race keeps the paid transcript instead of destroying it.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import Callable
from dataclasses import dataclass, replace
from pathlib import Path
from typing import TYPE_CHECKING, Any

from . import media_tools
from .asr_providers import LABELS, check_import, import_model, import_provider, transcribe_import
from .gateways import LiveAsrError, ProviderNotConfigured
from .gateways.soniox_async import (
    AsyncRequest,
    SonioxAsyncError,
    SonioxAsyncGateway,
    TranscriptionJob,
)
from .import_store import UNSETTLED, ImportConflict, ImportRecord, ImportSource, ImportStore, digest_file
from .import_temp import ImportTemp
from .knowledge.logsafe import error_note
from .media_source import PLATFORM_LABELS, video_source
from .native_io import disk_call

if TYPE_CHECKING:  # pragma: no cover
    from .runtime import Runtime
    from .settings_store import StoredSettings

logger = logging.getLogger(__name__)

#: Poll delays in seconds; the last value repeats until the deadline.
POLL_SCHEDULE: tuple[float, ...] = (2.0, 2.0, 3.0, 5.0, 8.0, 10.0)
#: A job still unfinished after this long is reported, not polled forever.
MAX_WAIT_S = 6 * 60 * 60
#: No queue: imports run side by side and beside a recording. The only bound is
#: protective — on-device recognition shares this computer's CPU, so at most this
#: many Local Whisper recognitions (imports plus live streams) may run at once;
#: the next one is refused with a reason, never queued. Cloud imports are unbounded.
MAX_LOCAL_RECOGNITIONS = 4
LOCAL_BUSY = (f"{MAX_LOCAL_RECOGNITIONS} on-device transcriptions are already running on this computer. "
              "Wait for one to finish, or use a cloud provider.")
DUPLICATE_VIDEO = "This video already has a session. Open it or confirm Transcribe again."
#: Where the user fixes it, by the names the Settings window shows (QA B6).
SONIOX_NO_KEY = "Soniox has no API key stored. Add one in Settings → Accounts & keys."
#: Transport failures tolerated in a row before the import is called failed.
MAX_TRANSPORT_FAILURES = 30


class ImportRejected(ValueError):
    """The request cannot start: unreadable file, no consent, no key."""


@dataclass(frozen=True)
class ImportRequest:
    session_id: str
    path: Path
    translate: bool
    declared_duration_ms: int | None
    url: str | None = None
    prepare_media: bool = False
    allow_duplicate: bool = False
    #: Spoken-language hints for this import only; ``None`` = the saved setting.
    used_languages: tuple[str, ...] | None = None
    #: Video metadata the caller already fetched (``media_tools.youtube_metadata``).
    metadata: dict[str, Any] | None = None


class ImportService:
    def __init__(self, runtime: Runtime) -> None:
        self._runtime = runtime
        self.store = ImportStore(runtime.db)
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._closing = False
        #: Admissions between the request and the spawned task (each may await).
        self._admitting = 0
        #: Local Whisper admissions reserved before their task exists.
        self._local_admitting = 0
        #: Video ids being admitted: two simultaneous requests for one video
        #: must not both pass the duplicate check.
        self._videos_admitting: set[str] = set()
        #: Sessions whose running task recognises on this computer.
        self._local_sessions: set[str] = set()
        #: Called with the session id when an import starts, settles or is cancelled.
        self._listeners: list[Callable[[str], None]] = []
        self.temp = ImportTemp(runtime.config.data_dir / "import-temp")

    def add_listener(self, listener: Callable[[str], None]) -> None:
        self._listeners.append(listener)

    def _notify(self, session_id: str) -> None:
        for listener in self._listeners:
            try:
                listener(session_id)
            except Exception as error:  # a listener never breaks an import
                # Ids and types only: the message/traceback can quote a file name or recognised text.
                logger.error("Import listener failed for %s: %s", session_id, error_note(error))

    @property
    def active(self) -> int:
        return self._admitting + sum(1 for task in self._tasks.values() if not task.done())

    def _local_running(self) -> int:
        """On-device recognitions now: local imports (running or admitted) and local live streams."""
        imports = sum(1 for session_id, task in self._tasks.items()
                      if not task.done() and session_id in self._local_sessions)
        streams = sum(1 for stream in self._runtime.native_streams.values()
                      if stream.provider == "local-whisper")
        return imports + self._local_admitting + streams

    def _reserve_local(self) -> None:
        """Synchronous check-and-reserve: no await between them, so no race past the bound."""
        if self._local_running() >= MAX_LOCAL_RECOGNITIONS:
            raise ImportConflict(LOCAL_BUSY)
        self._local_admitting += 1

    async def start(self, request: ImportRequest) -> ImportRecord:
        """Admit at once or refuse; simultaneous requests never form a queue."""
        self._claim()
        try:
            return await self._start(request)
        finally:
            self._admitting -= 1

    def _claim(self) -> None:
        if self._closing:
            raise ImportConflict("SKAZ is closing. Start the import again after it restarts.")
        self._admitting += 1

    async def _start(self, request: ImportRequest) -> ImportRecord:
        settings = await disk_call(self._runtime.settings_store.load)
        local = settings.transcription_provider == "local-whisper"
        if local:
            self._reserve_local()  # no await since the provider became known
        video_id: str | None = None
        try:
            if request.url:
                video_id = video_source(request.url).video_id
                if video_id in self._videos_admitting:
                    raise ImportConflict(DUPLICATE_VIDEO)
                self._videos_admitting.add(video_id)
            return await self._admit(request, settings)
        finally:
            if local:
                self._local_admitting -= 1
            if video_id is not None:
                self._videos_admitting.discard(video_id)

    async def _admit(self, request: ImportRequest, settings: StoredSettings) -> ImportRecord:
        if settings.transcription_provider == "soniox":
            if not settings.cloud_consent:
                raise ProviderNotConfigured(
                    "Importing a file sends its audio to Soniox. Turn on “Send audio to Soniox” in "
                    "Settings → Recording & speech."
                )
            if not await disk_call(self._runtime.api_key, "soniox"):
                raise ProviderNotConfigured(SONIOX_NO_KEY)
        else:
            # The provider is fixed now and recorded on the import; a later settings
            # change never silently moves this file to another provider.
            await disk_call(check_import, self._runtime, settings, translate=request.translate)
        info: dict[str, Any] = {}
        duration = request.declared_duration_ms
        if request.url:
            # Any host of the video table (decision 40). The stored kind stays "youtube":
            # it means "a video link" to the legacy store and archive (A-n in the S3 report).
            video = video_source(request.url)
            if not request.allow_duplicate and bool(
                await disk_call(self.store.matching_video, video.video_id)
            ):
                raise ImportConflict(DUPLICATE_VIDEO)
            info = request.metadata or await media_tools.video_metadata(video.url)
            duration = info["duration_ms"]
            title = str(info.get("title") or f"{PLATFORM_LABELS[video.platform]} video")
            source = ImportSource("", title, 0, 0, "", "youtube", video.url, video.video_id, True)
        else:
            source = await disk_call(_describe_source, request.path)
            if request.prepare_media:
                info = request.metadata or await media_tools.local_metadata(request.path)
                duration = info["duration_ms"]
                source = replace(source, prepare_media=True)
        languages = request.used_languages
        if languages is None and settings.used_languages is not None:
            languages = tuple(settings.used_languages)
        record = await disk_call(
            self.store.create, request.session_id, source=source, model=import_model(settings),
            translate=request.translate,
            translation_target_language=settings.translation_target_language,
            used_languages=languages,
            declared_duration_ms=duration,
        )
        self._spawn(record)
        return replace(record, chapters=tuple(info.get("chapters") or ()))

    def resume(self) -> None:
        """Mark unfinished jobs interrupted (only an explicit retry resumes them) and drop the
        temporary media no import can use any more (QA E13)."""
        self.store.interrupt()
        self.sweep_temp()

    def sweep_temp(self) -> int:
        """Remove ``import-temp/<session>`` whose import is gone, finished or cancelled.

        A failed or interrupted import keeps its prepared audio: Retry starts from it. A
        deleted material's import is cancelled with its session, so its media goes too.
        """
        removed = 0
        for session_id in self.temp.sessions():
            record = self.store.get(session_id)
            try:
                if record is not None and record.status not in ("completed", "cancelled"):
                    if record.status in ("failed", "interrupted"):
                        self.temp.discard_pcm(session_id)
                        if record.source.url:
                            self.temp.discard_link_downloads(session_id)
                    continue
                self.temp.remove(session_id)
            except (OSError, ValueError) as error:
                logger.warning("Temporary import media of %s not removed: %s", session_id, error_note(error))
                continue
            removed += 1
        if removed:
            logger.info("Removed temporary media of %d finished or deleted import(s)", removed)
        return removed

    async def retry(self, session_id: str) -> ImportRecord:
        self._claim()
        local = False
        try:
            settings = await disk_call(self._runtime.settings_store.load)
            previous = await disk_call(self.store.get, session_id)
            if previous is None or previous.status not in ("failed", "interrupted"):
                raise ImportConflict("Only a failed or interrupted import can be retried.")
            if session_id in self._tasks and not self._tasks[session_id].done():
                raise ImportConflict("This import is still running.")
            if import_provider(previous.model) == "local-whisper":
                self._reserve_local()
                local = True
                # On-device work has no remote job to reconcile: run it again.
                record = await disk_call(self.store.retry, session_id)
                self._spawn(record)
                return record
            if not settings.cloud_consent:
                raise ProviderNotConfigured("Enable cloud processing before retrying an import.")
            if import_provider(previous.model) == "openai":
                record = await disk_call(self.store.retry, session_id)
                self._spawn(record)
                return record
            gateway = await self._gateway()
            if previous.transcription_id:
                job = await gateway.status(previous.transcription_id)
                if job.status == "error":
                    # Only an explicit retry of a definitively failed job may create paid work.
                    await self._release(previous, delete_job=True)
                    await disk_call(self.store.reset_failed_job, session_id)
            record = await disk_call(self.store.retry, session_id)
            self._spawn(record)
            return record
        finally:
            self._admitting -= 1
            if local:
                self._local_admitting -= 1

    def _spawn(self, record: ImportRecord) -> None:
        if self._closing:
            return
        session_id = record.session_id
        if import_provider(record.model) == "local-whisper":
            self._local_sessions.add(session_id)
        task = asyncio.create_task(self._run(session_id), name=f"import-{session_id}")
        self._tasks[session_id] = task
        task.add_done_callback(lambda finished: self._forget(session_id, finished))
        self._notify(session_id)

    def _forget(self, session_id: str, task: asyncio.Task[None]) -> None:
        if self._tasks.get(session_id) is task:
            self._tasks.pop(session_id, None)
            self._local_sessions.discard(session_id)
        if not task.cancelled() and task.exception() is not None:
            logger.warning("Import task for %s ended unexpectedly", session_id,
                           exc_info=task.exception())
        self._notify(session_id)

    async def cancel(self, session_id: str) -> ImportRecord:
        """Stop an in-flight import, then release provider-side resources.

        A job that finished first is kept: it is already paid for, and deleting a
        completed transcript to honour a cancellation destroys value the user
        cannot get back.
        """
        record = await disk_call(self.store.get, session_id)
        if record is None:
            raise ImportConflict("This session is not an import.")
        if record.status == "completed":
            return record
        task = self._tasks.get(session_id)
        if task is not None and not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        settled = await disk_call(self.store.get, session_id)
        if settled is not None and settled.status == "completed":
            return settled
        cancelled = await disk_call(self.store.mark_cancelled, session_id)
        await self._release(settled or record, delete_job=True)
        await disk_call(self.temp.remove, session_id)
        self._notify(session_id)
        return cancelled

    async def prepare_delete(self, session_id: str) -> None:
        """Stop imports and drain final projection before either delete endpoint."""
        record = await disk_call(self.store.get, session_id)
        if record is not None and record.status not in ("completed", "cancelled"):
            await self.cancel(session_id)
        task = self._tasks.get(session_id)
        if task is not None:
            await asyncio.gather(task, return_exceptions=True)

    async def _run(self, session_id: str) -> None:
        record = await disk_call(self.store.get, session_id)
        if record is None or record.status not in UNSETTLED:
            return
        try:
            await self._execute(record)
        except asyncio.CancelledError:
            raise
        except (SonioxAsyncError, LiveAsrError) as error:
            await self._fail(session_id, str(error))
        except (ImportConflict, ProviderNotConfigured, OSError, media_tools.MediaError) as error:
            await self._fail(session_id, str(error))
        except Exception as error:
            # H5: anything else (a bug, a broken model cache, a corrupt row) used to end the task and
            # leave the import "running" until the app restarted. It fails now, with Retry available.
            logger.error("Import %s failed unexpectedly: %s", session_id, error_note(error))
            kind = type(error).__name__
            await self._fail(session_id, f"The import stopped unexpectedly ({kind}). Retry it; if it keeps "
                                         "failing, open the logs.")

    async def _execute(self, record: ImportRecord) -> None:
        if import_provider(record.model) != "soniox":
            await self._execute_direct(record)
            return
        gateway = await self._gateway()
        session_id = record.session_id
        if record.transcription_id is None:
            file_id = record.provider_file_id
            if file_id is None:
                path = await self._audio_path(record)
                await disk_call(self.store.mark_uploading, session_id)
                uploaded = await gateway.upload_path(path)
                file_id = uploaded.id
                record = await disk_call(
                    self.store.mark_uploaded, session_id, provider_file_id=file_id
                )
            target, languages = await disk_call(self.store.recognition_settings, session_id)
            await disk_call(self.store.mark_submitting, session_id)
            job = await gateway.create(file_id=file_id, request=AsyncRequest(
                translation_target_language=target if record.translate else None,
                used_languages=languages,
            ))
            # A crash before this write leaves submission_pending, refusing blind retry.
            record = await disk_call(
                self.store.mark_processing, session_id, transcription_id=job.id
            )
        transcription_id = record.transcription_id
        assert transcription_id is not None
        job = await self._await_completion(gateway, session_id, transcription_id)
        transcript = await gateway.transcript(transcription_id)
        # Provider cleanup is best-effort, not proof of remote deletion. The job
        # ID stays stored so interrupted local settlement can re-read its result.
        await self._release(record, delete_job=False)
        # The job ID remains usable if cleanup or a crash interrupts completion.
        await disk_call(self.temp.remove, session_id)
        await disk_call(
            self.store.apply_transcript, session_id, tokens=transcript.tokens,
            audio_duration_ms=job.audio_duration_ms or 0,
        )
        self._runtime.mark_verified(
            "asr", "soniox", record.model, "Transcribed an imported audio file through this installation",
        )

    async def _execute_direct(self, record: ImportRecord) -> None:
        """Local Whisper or OpenAI: decode to 16 kHz PCM, transcribe, store like Soniox."""
        session_id = record.session_id
        provider = import_provider(record.model)
        path = await self._audio_path(record)
        await disk_call(self.store.stage, session_id, "preparing")
        directory = await disk_call(self.temp.directory, session_id)
        try:
            pcm = await media_tools.decode_pcm16k(path, directory)
            await disk_call(self.store.stage, session_id, "processing")
            target, languages = await disk_call(self.store.recognition_settings, session_id)
            transcript = await transcribe_import(
                self._runtime, record.model, pcm, languages=languages,
                translation_target=target if record.translate else None,
            )
        finally:
            with contextlib.suppress(OSError, ValueError):
                await disk_call(self.temp.discard_pcm, session_id)
        await disk_call(self.temp.remove, session_id)
        await disk_call(
            self.store.apply_transcript, session_id, tokens=transcript.tokens,
            audio_duration_ms=transcript.duration_ms,
        )
        self._runtime.mark_verified(
            "asr", provider, record.model.partition("/")[2],
            f"Transcribed an imported audio file with {LABELS[provider]} through this installation",
        )

    async def _audio_path(self, record: ImportRecord) -> Path:
        if not record.source.prepare_media:
            return Path(record.source.path)
        directory = await disk_call(self.temp.directory, record.session_id)
        ready = directory / "ready.m4a"
        if record.source.url:
            await disk_call(self.temp.discard_link_downloads, record.session_id)
        if ready.is_file() and not ready.is_symlink():
            return ready
        if record.source.url:
            try:
                await disk_call(self.store.stage, record.session_id, "downloading")
                source = await media_tools.download_audio(record.source.url, directory)
                await disk_call(self.store.stage, record.session_id, "preparing")
                audio = await media_tools.extract_audio(source, directory)
            finally:
                await disk_call(self.temp.discard_link_downloads, record.session_id)
        else:
            await disk_call(self.store.stage, record.session_id, "preparing")
            audio = await media_tools.extract_audio(Path(record.source.path), directory)
        await disk_call(audio.replace, ready)
        return ready

    async def _await_completion(
        self, gateway: SonioxAsyncGateway, session_id: str, transcription_id: str,
    ) -> TranscriptionJob:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + MAX_WAIT_S
        transport_failures = 0
        for attempt in range(1 << 30):
            delay = POLL_SCHEDULE[min(attempt, len(POLL_SCHEDULE) - 1)]
            await asyncio.sleep(delay)
            if loop.time() > deadline:
                raise SonioxAsyncError(
                    "Soniox did not finish this transcription within six hours.", retryable=False,
                )
            try:
                job = await gateway.status(transcription_id)
            except SonioxAsyncError as error:
                if not error.retryable:
                    raise
                # The job is unaffected by our connectivity; keep waiting for it.
                transport_failures += 1
                if transport_failures > MAX_TRANSPORT_FAILURES:
                    raise
                continue
            transport_failures = 0
            if job.status == "completed":
                return job
            if job.status == "error":
                raise SonioxAsyncError(
                    _failure_text(job.error_type, job.error_message), retryable=False,
                )
        raise AssertionError("unreachable")  # pragma: no cover

    async def _release(self, record: ImportRecord, *, delete_job: bool) -> None:
        """Remove provider-side copies. Never fails the import over cleanup."""
        try:
            gateway = await self._gateway()
        except ProviderNotConfigured:
            return
        if record.provider_file_id is not None:
            with contextlib.suppress(SonioxAsyncError):
                await gateway.delete_file(record.provider_file_id)
        if delete_job and record.transcription_id is not None:
            # The provider refuses while a job is processing; that is expected and
            # harmless — unused jobs expire on their side after 30 days.
            with contextlib.suppress(SonioxAsyncError):
                await gateway.delete_transcription(record.transcription_id)

    async def _fail(self, session_id: str, error: str) -> None:
        record = await disk_call(self.store.get, session_id)
        if record is None or record.status not in UNSETTLED:
            return
        await disk_call(self.store.mark_failed, session_id, error=error)

    async def _gateway(self) -> SonioxAsyncGateway:
        key = await disk_call(self._runtime.api_key, "soniox")
        if not key:
            raise ProviderNotConfigured(SONIOX_NO_KEY)
        return SonioxAsyncGateway(api_key=key, http=self._runtime.http)

    async def close(self) -> None:
        self._closing = True
        tasks = [task for task in self._tasks.values() if not task.done()]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)


def _failure_text(error_type: str | None, error_message: str | None) -> str:
    detail = " ".join(part for part in (error_type, error_message) if part)
    return f"Soniox could not transcribe this file: {detail}" if detail else (
        "Soniox could not transcribe this file."
    )


def _describe_source(path: Path) -> ImportSource:
    if not path.is_file():
        raise ImportRejected("The selected file no longer exists.")
    stat = path.stat()
    if stat.st_size <= 0:
        raise ImportRejected("The selected file is empty.")
    return ImportSource(
        path=str(path), name=path.name, size_bytes=stat.st_size,
        mtime_ns=stat.st_mtime_ns, sha256=digest_file(path),
    )
