import time
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

from backend.client import HOST

PROBE_INTERVAL = 0.06
MAX_PROBES = 22
MAX_TOTAL_DURATION = 2.2


def _probe_once(client, url: str) -> tuple[float, float, float]:
    """Send a single lightweight HEAD request and parse its Date header.

    Returns ``(server_sec_ts, local_mid_ts, rtt_sec)``.
    """
    wall0 = time.time()
    t0 = time.perf_counter()
    # Do not follow the CAS redirect: the Date header from the EAMS response is
    # sufficient and avoids an unnecessary extra request.
    resp = client.ids.head(url, headers=client.headers, allow_redirects=False)
    t1 = time.perf_counter()
    rtt = max(0.0, t1 - t0)
    local_mid_ts = wall0 + rtt / 2.0

    date_header = resp.headers.get("Date")
    if not date_header:
        raise Exception("Server did not return Date header")

    server_dt = parsedate_to_datetime(date_header)
    if server_dt.tzinfo is None:
        server_dt = server_dt.replace(tzinfo=timezone.utc)
    return server_dt.timestamp(), local_mid_ts, rtt


def sync_server_time(client) -> dict:
    """Synchronize local clock with the server Date header using second-boundary probing.

    HTTP ``Date`` headers only have 1-second integer resolution. By sending a
    short burst of lightweight ``HEAD`` probes (~60ms spacing) to catch the
    exact moment the ``Date`` header ticks from ``T`` to ``T + 1``, quantization
    error drops from 0–1000ms down to ~30–60ms.

    ``offset_ms = server_time - local_time`` (positive means local is behind).
    """
    url = f"{HOST}/eams/stdElectCourse!innerIndex.action?projectId=1"
    start_mono = time.monotonic()

    # First probe must succeed; propagate errors directly.
    first_sample = _probe_once(client, url)
    samples: list[tuple[float, float, float]] = [first_sample]
    prev = first_sample

    while (
        len(samples) < MAX_PROBES
        and (time.monotonic() - start_mono) < MAX_TOTAL_DURATION
    ):
        last_rtt = prev[2]
        sleep_for = max(0.0, PROBE_INTERVAL - last_rtt)
        if sleep_for > 0:
            time.sleep(sleep_for)
        if (time.monotonic() - start_mono) >= MAX_TOTAL_DURATION:
            break

        try:
            curr = _probe_once(client, url)
        except Exception:
            # Keep already-collected samples and fall back gracefully.
            break

        samples.append(curr)
        curr_sec_ts, curr_local_mid_ts, curr_rtt = curr
        prev_sec_ts, prev_local_mid_ts, prev_rtt = prev

        if curr_sec_ts == prev_sec_ts:
            # Tighten the left edge of the second bracket.
            prev = curr
            continue

        if round(curr_sec_ts - prev_sec_ts) == 1:
            boundary_local_ts = (prev_local_mid_ts + curr_local_mid_ts) / 2.0
            offset_sec = curr_sec_ts - boundary_local_ts
            half_gap = max(0.0, (curr_local_mid_ts - prev_local_mid_ts) / 2.0)
            precision_ms = (half_gap + max(prev_rtt, curr_rtt) / 2.0) * 1000.0
            avg_rtt_ms = ((prev_rtt + curr_rtt) / 2.0) * 1000.0
            local_dt = datetime.fromtimestamp(boundary_local_ts, tz=timezone.utc)
            server_dt = datetime.fromtimestamp(curr_sec_ts, tz=timezone.utc)
            return {
                "server_time": server_dt.isoformat(),
                "local_time": local_dt.isoformat(),
                "offset_ms": offset_sec * 1000.0,
                "rtt_ms": avg_rtt_ms,
                "precision_ms": precision_ms,
                "probes": len(samples),
                "boundary_detected": True,
            }

        # Skipped second or load-balancer skew: reset bracket and keep trying.
        prev = curr

    # Fallback: pick the minimum-RTT sample and assume floor midpoint (+0.5s).
    best_sec_ts, best_local_mid_ts, best_rtt = min(samples, key=lambda s: s[2])
    estimated_server_ts = best_sec_ts + 0.5
    offset_sec = estimated_server_ts - best_local_mid_ts
    precision_ms = (0.5 + best_rtt / 2.0) * 1000.0
    local_dt = datetime.fromtimestamp(best_local_mid_ts, tz=timezone.utc)
    server_dt = datetime.fromtimestamp(estimated_server_ts, tz=timezone.utc)

    return {
        "server_time": server_dt.isoformat(),
        "local_time": local_dt.isoformat(),
        "offset_ms": offset_sec * 1000.0,
        "rtt_ms": best_rtt * 1000.0,
        "precision_ms": precision_ms,
        "probes": len(samples),
        "boundary_detected": False,
    }
