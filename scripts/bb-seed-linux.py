"""Run the pinned BB schema migration without network access on Linux."""

import ctypes
import errno
import os
import socket
import sys


def deny_network() -> None:
    # libseccomp resolves syscall numbers for the host architecture. The filter
    # persists across exec and is inherited by every child of the migration.
    lib = ctypes.CDLL("libseccomp.so.2")
    lib.seccomp_init.argtypes = [ctypes.c_uint32]
    lib.seccomp_init.restype = ctypes.c_void_p
    lib.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    lib.seccomp_rule_add.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint]
    lib.seccomp_load.argtypes = [ctypes.c_void_p]
    lib.seccomp_release.argtypes = [ctypes.c_void_p]
    lib.seccomp_release.restype = None
    allow = 0x7FFF0000  # SCMP_ACT_ALLOW
    deny = 0x00050000 | errno.EPERM  # SCMP_ACT_ERRNO(EPERM)
    ctx = lib.seccomp_init(allow)
    if not ctx:
        raise RuntimeError("Could not initialize the BB migration sandbox")
    try:
        calls = (
            "socket socketpair connect bind listen accept accept4 sendto sendmsg sendmmsg "
            "recvfrom recvmsg recvmmsg io_uring_setup"
        )
        for name in calls.split():
            number = lib.seccomp_syscall_resolve_name(name.encode("ascii"))
            if number < 0 or lib.seccomp_rule_add(ctx, deny, number, 0) != 0:
                raise RuntimeError(f"Could not block {name} for the BB migration")
        if lib.seccomp_load(ctx) != 0:
            raise RuntimeError("Could not load the BB migration sandbox")
    finally:
        lib.seccomp_release(ctx)

    try:
        with socket.socket():
            raise RuntimeError("The BB migration sandbox allowed a network socket")
    except PermissionError as exc:
        if exc.errno != errno.EPERM:
            raise


if __name__ == "__main__":
    deny_network()
    os.execv(sys.argv[1], sys.argv[1:])
