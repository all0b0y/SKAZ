"""Fit a prefix measured on the fully encoded response, including its cursor."""
from collections.abc import Callable


def fitting(length: int, fits: Callable[[int], bool]) -> int:
    if fits(length):
        return length
    low, high = 0, length
    while low + 1 < high:
        mid = (low + high) // 2
        if fits(mid):
            low = mid
        else:
            high = mid
    return low
