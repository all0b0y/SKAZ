"""[perf:C08] Import scheduling must leave the general executor available."""

import asyncio
import contextvars
import threading

import pytest

from skaz.file_import import file_import_call
from skaz.native_io import disk_call


async def test_import_has_its_own_serial_thread_and_preserves_context() -> None:
    scope = contextvars.ContextVar[str]("probe")
    scope.set("first")
    worker, value = await file_import_call(lambda: (threading.get_ident(), scope.get()))
    assert value == "first"
    assert worker != threading.get_ident()
    assert await disk_call(threading.get_ident) != worker
    scope.set("next")
    assert await file_import_call(lambda: (threading.get_ident(), scope.get())) == (worker, "next")


async def test_cancelled_file_import_drains_before_returning() -> None:
    started = asyncio.Event()
    release = threading.Event()
    finished = threading.Event()
    loop = asyncio.get_running_loop()

    def write() -> None:
        loop.call_soon_threadsafe(started.set)
        if release.wait(timeout=5):
            finished.set()

    task = asyncio.create_task(file_import_call(write))
    try:
        await asyncio.wait_for(started.wait(), timeout=3)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
        assert await disk_call(release.is_set) is False
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert finished.is_set()
