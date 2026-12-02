"""Unit tests for the bounded-LRU sliding-window rate limiter."""

from jarvis.rate_limit import SlidingWindowRateLimiter


def test_rate_limiter_enforces_sliding_window_and_reset():
    limiter = SlidingWindowRateLimiter(limit=3, window_seconds=60.0, max_keys=10)
    assert limiter.allow("1.2.3.4", now=10.0)
    assert limiter.allow("1.2.3.4", now=20.0)
    assert limiter.allow("1.2.3.4", now=30.0)
    assert not limiter.allow("1.2.3.4", now=40.0)
    # First attempt at t=10 expires once clock passes 70.
    assert limiter.allow("1.2.3.4", now=71.0)
    limiter.reset("1.2.3.4")
    assert limiter.allow("1.2.3.4", now=72.0)


def test_rate_limiter_cardinality_stays_bounded_above_max_keys():
    limiter = SlidingWindowRateLimiter(limit=2, window_seconds=60.0, max_keys=5)
    for i in range(50):
        assert limiter.allow(f"203.0.113.{i}", now=100.0 + i * 0.1)
        assert len(limiter) <= 5
    assert len(limiter) == 5


def test_rate_limiter_prunes_expired_keys_before_evicting_active_lru():
    limiter = SlidingWindowRateLimiter(limit=2, window_seconds=60.0, max_keys=2)
    assert limiter.allow("old-ip", now=0.0)
    assert limiter.allow("active-ip", now=50.0)
    assert limiter.allow("active-ip", now=55.0)
    # At t=61, old-ip is expired while active-ip still has 2 active attempts.
    assert limiter.allow("new-ip", now=61.0)
    assert len(limiter) == 2
    assert not limiter.allow("active-ip", now=62.0)
