"""Bounded in-memory sliding-window rate limiter."""

import threading
import time
from collections import OrderedDict, deque


class SlidingWindowRateLimiter:
    """Per-key sliding-window rate limiter with bounded LRU key cardinality and TTL pruning."""

    def __init__(self, *, limit: int = 10, window_seconds: float = 60.0, max_keys: int = 4096):
        if limit < 1:
            raise ValueError("limit must be at least 1")
        if window_seconds <= 0:
            raise ValueError("window_seconds must be positive")
        if max_keys < 1:
            raise ValueError("max_keys must be at least 1")
        self.limit = limit
        self.window_seconds = window_seconds
        self.max_keys = max_keys
        self._buckets: OrderedDict[str, deque[float]] = OrderedDict()
        self._lock = threading.Lock()

    def _prune(self, bucket: deque[float], cutoff: float) -> None:
        while bucket and bucket[0] < cutoff:
            bucket.popleft()

    def allow(self, key: str, now: float | None = None) -> bool:
        """Record an attempt for ``key`` if under ``limit`` in the window; return False if limited."""
        clock = time.monotonic() if now is None else now
        cutoff = clock - self.window_seconds
        with self._lock:
            bucket = self._buckets.get(key)
            if bucket is not None:
                self._prune(bucket, cutoff)
                if not bucket:
                    del self._buckets[key]
                    bucket = None
            if bucket is None:
                while len(self._buckets) >= self.max_keys:
                    oldest_key, oldest_bucket = next(iter(self._buckets.items()))
                    self._prune(oldest_bucket, cutoff)
                    if not oldest_bucket:
                        del self._buckets[oldest_key]
                    else:
                        self._buckets.popitem(last=False)
                bucket = deque()
                self._buckets[key] = bucket
            else:
                self._buckets.move_to_end(key)
            if len(bucket) >= self.limit:
                return False
            bucket.append(clock)
            return True

    def reset(self, key: str) -> None:
        """Clear recorded attempts for ``key``."""
        with self._lock:
            self._buckets.pop(key, None)

    def clear(self) -> None:
        """Remove all tracked keys."""
        with self._lock:
            self._buckets.clear()

    def __len__(self) -> int:
        with self._lock:
            return len(self._buckets)
