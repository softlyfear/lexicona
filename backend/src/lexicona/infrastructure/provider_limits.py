import asyncio
import math
from collections import Counter, deque
from collections.abc import Callable
from time import monotonic

MINUTE = 60
DAY = 24 * 60 * MINUTE


class ProviderBusy(Exception):
    def __init__(self, retry_after: int) -> None:
        self.retry_after = retry_after


class ProviderLimits:
    """Rolling admission limits shared by all dictionary providers in this app process."""

    def __init__(
        self,
        *,
        concurrent: int = 4,
        concurrent_per_account: int = 1,
        calls_per_minute: int = 60,
        calls_per_account_per_minute: int = 12,
        calls_per_day: int = 300,
    ) -> None:
        self.concurrent = concurrent
        self.concurrent_per_account = concurrent_per_account
        self.calls_per_minute = calls_per_minute
        self.calls_per_account_per_minute = calls_per_account_per_minute
        self.calls_per_day = calls_per_day
        self._active: Counter[str] = Counter()
        self._starts: deque[tuple[float, str]] = deque()

    async def call[T](self, owner_id: str, deadline: float, work: Callable[[], T]) -> T:
        loop = asyncio.get_running_loop()
        if loop.time() >= deadline:
            raise TimeoutError
        if (
            self._active.total() >= self.concurrent
            or self._active[owner_id] >= self.concurrent_per_account
        ):
            raise ProviderBusy(2)
        now = monotonic()
        while self._starts and self._starts[0][0] <= now - DAY:
            self._starts.popleft()
        recent = []
        account_starts = []
        for started, owner in reversed(self._starts):
            if started <= now - MINUTE:
                break
            recent.append(started)
            if owner == owner_id:
                account_starts.append(started)
        retry_at = now
        if len(self._starts) >= self.calls_per_day:
            retry_at = self._starts[0][0] + DAY
        if len(recent) >= self.calls_per_minute:
            retry_at = max(retry_at, recent[-1] + MINUTE)
        if len(account_starts) >= self.calls_per_account_per_minute:
            retry_at = max(retry_at, account_starts[-1] + MINUTE)
        if retry_at > now:
            raise ProviderBusy(math.ceil(retry_at - now))

        future = loop.run_in_executor(None, work)
        self._active[owner_id] += 1
        self._starts.append((now, owner_id))

        def finished(result: asyncio.Future[T]) -> None:
            self._active[owner_id] -= 1
            if not self._active[owner_id]:
                del self._active[owner_id]
            if not result.cancelled():
                # The request may have stopped awaiting this worker.
                result.exception()

        future.add_done_callback(finished)
        # A timeout/disconnect must not free a slot while the thread still runs.
        async with asyncio.timeout_at(deadline):
            return await asyncio.shield(future)
