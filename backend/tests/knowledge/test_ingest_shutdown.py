import asyncio
import threading

import pytest

from skaz.knowledge.ingest.jobs import JobRecord
from skaz.knowledge.ingest.service import IngestService
from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.markdown.source import FragmentInput
from skaz.knowledge.service import KnowledgeService


@pytest.mark.parametrize("phase", ["before_claim", "after_claim", "cancel_claim"])
async def test_close_drains_the_queue_claim_before_reopening(
    ready: KnowledgeService, monkeypatch: pytest.MonkeyPatch, phase: str,
) -> None:
    source = ready.create_material(INBOX_ID, "Source", "text", [FragmentInput(text="A sample note.")])
    ingest = IngestService(ready)
    job = ingest.jobs.create(source.manifest.id, state="queued")
    in_claim = threading.Event()
    release_claim = threading.Event()
    claim_next = ingest.jobs.claim_next

    def delayed_claim() -> JobRecord | None:
        claimed = claim_next() if phase != "before_claim" else None
        in_claim.set()
        assert release_claim.wait(5)
        return claim_next() if phase == "before_claim" else claimed

    monkeypatch.setattr(ingest.jobs, "claim_next", delayed_claim)
    ingest.resume()
    pump = ingest._pump_task
    assert pump is not None
    closers: list[asyncio.Task[None]] = []
    stop: asyncio.Task[JobRecord] | None = None
    try:
        assert await asyncio.to_thread(in_claim.wait, 3)
        if phase == "cancel_claim":
            loop = asyncio.get_running_loop()
            saw_running = asyncio.Event()
            get_job = ingest.job

            def read_running(job_id: str) -> JobRecord:
                record = get_job(job_id)
                if record.state == "running":
                    loop.call_soon_threadsafe(saw_running.set)
                return record

            monkeypatch.setattr(ingest, "job", read_running)
            stop = asyncio.create_task(ingest.cancel(job.id))
            await asyncio.wait_for(saw_running.wait(), 3)

        for index in range(2):
            closer = asyncio.create_task(ingest.close())
            closers.append(closer)
            await asyncio.sleep(0)
            assert not closer.done()
            if index == 0 and phase == "after_claim":
                closer.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await closer

        release_claim.set()
        await asyncio.wait_for(asyncio.gather(*(closer for closer in closers if not closer.cancelled())), 3)
        await ingest.close()
        assert pump.done()
        assert not ingest.active_jobs()
        state = "queued"
        if stop is not None:
            state = "cancelled"
            assert (await asyncio.wait_for(stop, 3)).state == state
        assert ingest.job(job.id).state == state

        ready.close()
        reopened = KnowledgeService(ready.data_dir, documents_dir=ready.documents_dir,
                                    documents_sandbox=ready.documents_sandbox)
        try:
            replacement = IngestService(reopened)
            assert replacement.job(job.id).state == state
            assert not replacement.active_jobs()
        finally:
            reopened.close()
    finally:
        release_claim.set()
        await asyncio.gather(pump, *closers, return_exceptions=True)
        if stop is not None:
            await asyncio.gather(stop, return_exceptions=True)
