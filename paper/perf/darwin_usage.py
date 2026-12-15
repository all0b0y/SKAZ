"""Additional process counters for the macOS benchmark. No elevated privileges.

The ABI below is the fixed RUSAGE_INFO_V0 layout from the local macOS SDK,
usr/include/sys/resource.h and usr/include/libproc.h. It is not a scanner:
the caller supplies individual PIDs from the isolated instance's process tree.
"""

import ctypes
import sys
from typing import NamedTuple


class _RusageInfoV0(ctypes.Structure):
    _fields_ = [
        ("uuid", ctypes.c_uint8 * 16),
        ("user_time", ctypes.c_uint64),
        ("system_time", ctypes.c_uint64),
        ("pkg_idle_wkups", ctypes.c_uint64),
        ("interrupt_wkups", ctypes.c_uint64),
        ("pageins", ctypes.c_uint64),
        ("wired_size", ctypes.c_uint64),
        ("resident_size", ctypes.c_uint64),
        ("phys_footprint", ctypes.c_uint64),
        ("start_abstime", ctypes.c_uint64),
        ("exit_abstime", ctypes.c_uint64),
    ]


def _rusage():
    if sys.platform != "darwin" or ctypes.sizeof(_RusageInfoV0) != 96:
        return None
    try:
        read = ctypes.CDLL("/usr/lib/libproc.dylib").proc_pid_rusage
        read.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.POINTER(_RusageInfoV0)]
        read.restype = ctypes.c_int
        return read
    except (AttributeError, OSError):
        return None


_READ = _rusage()


class Usage(NamedTuple):
    footprint_mib: float
    idle_wakeups: int
    interrupt_wakeups: int


def process_usage(pid: int) -> Usage | None:
    if _READ is None or pid < 2:
        return None
    record = _RusageInfoV0()
    if _READ(pid, 0, ctypes.byref(record)) != 0:
        return None
    return Usage(record.phys_footprint / 1048576, record.pkg_idle_wkups, record.interrupt_wkups)
