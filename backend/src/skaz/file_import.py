"""One utility-priority worker for desktop file imports, independent of interactive reads."""

from __future__ import annotations

import asyncio
import contextvars
import functools
import sys
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from typing import ParamSpec, TypeVar

from .native_io import drain_on_cancel

P = ParamSpec("P")
T = TypeVar("T")


def _lower_priority() -> None:
    # Only ever execute on our own thread. Never change the main process or
    # a worker shared with the event loop, live speech, or foreground reads.
    try:
        if sys.platform == "darwin":
            import ctypes

            set_qos = ctypes.CDLL(None).pthread_set_qos_class_self_np
            set_qos.argtypes = [ctypes.c_uint, ctypes.c_int]
            set_qos.restype = ctypes.c_int
            set_qos(0x11, 0)  # QOS_CLASS_UTILITY, sys/qos.h
        elif sys.platform == "win32":
            import ctypes

            kernel = ctypes.WinDLL("kernel32")
            kernel.GetCurrentThread.restype = ctypes.c_void_p
            kernel.SetThreadPriority.argtypes = [ctypes.c_void_p, ctypes.c_int]
            kernel.SetThreadPriority(kernel.GetCurrentThread(), -1)  # THREAD_PRIORITY_BELOW_NORMAL
    except (AttributeError, OSError):
        # Thread priority is advisory. File processing still works with a single worker.
        pass


# Threads are created lazily. No timer or maintenance job runs between imports.
_imports = ThreadPoolExecutor(max_workers=1, thread_name_prefix="SKAZ-import", initializer=_lower_priority)


async def file_import_call(function: Callable[P, T], /, *args: P.args, **kwargs: P.kwargs) -> T:
    loop = asyncio.get_running_loop()
    context = contextvars.copy_context()
    work = functools.partial(context.run, function, *args, **kwargs)
    return await drain_on_cancel(loop.run_in_executor(_imports, work))
