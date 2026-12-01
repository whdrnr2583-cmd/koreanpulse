"""Offline regressions for delayed polling and durable delivery progress."""
from datetime import date

import pytest

from koreanpulse.alerts import AlertResult, Channel
from koreanpulse.models import Filing
from koreanpulse.watchlist import Watchlist, load_watchlists, poll_watchlist, save_watchlists


def make_filing(receipt_no, *, corp_code="00126380", red_flags=None):
    return Filing(
        receipt_no=receipt_no, corp_code=corp_code, corp_name_ko="Synthetic company",
        filing_type="B", filing_type_label_ko="test", filing_type_label_en="test",
        title="Synthetic filing", filed_at="2026-07-15", red_flags=red_flags or [],
        dart_url=f"https://dart.fss.or.kr/dsaf001/main.do?rcpNo={receipt_no}",
        attribution="Source: DART",
    )


def make_watchlist(**kwargs):
    return Watchlist(
        id="test", owner="synthetic@example.invalid", channel_url="https://example.invalid",
        corp_codes=kwargs.pop("corp_codes", ["00126380"]), **kwargs,
    )


class Sender:
    def __init__(self, fail_receipts=None):
        self.sent = []
        self.fail_receipts = fail_receipts or set()

    async def __call__(self, url, *, title, body):
        receipt = next(line.split(": ")[1] for line in body.splitlines()
                       if line.startswith("DART receipt:"))
        ok = receipt not in self.fail_receipts
        if ok:
            self.sent.append(receipt)
        return AlertResult(ok=ok, channel=Channel.DISCORD, status_code=204 if ok else 503)


def window_fetch(filings):
    async def fetch(*, corp_code, bgn_de, end_de):
        return [f for f in filings if bgn_de <= f.filed_at.date() <= end_de]
    return fetch


@pytest.mark.asyncio
async def test_210_receipts_drain_once_across_reload_and_advancing_days(tmp_path):
    wl = make_watchlist(last_checked="2026-07-15")
    filings = [
        make_filing(f"receipt-{i:04d}", red_flags=["rehabilitation"])
        for i in range(210)
    ]
    sender = Sender()
    path = tmp_path / "state.json"
    delivered = []
    for day in range(45):
        result = await poll_watchlist(
            wl, today=date(2026, 7, 17 + min(day, 10)),
            fetch=window_fetch(filings), send=sender,
        )
        delivered.extend(result.delivered)
        save_watchlists([wl], path)
        wl = load_watchlists(path)[0]
    assert len(delivered) == len(set(delivered)) == 210
    assert wl.last_checked == "2026-07-27"
    assert len(wl.delivered_receipts["00126380"]) <= 200


@pytest.mark.asyncio
async def test_first_poll_backlog_window_survives_a_long_gap_and_reload(tmp_path):
    wl = make_watchlist()
    filings = [make_filing(f"r-{i}", red_flags=["rehabilitation"]) for i in range(8)]
    sender = Sender()
    first = await poll_watchlist(
        wl, today=date(2026, 7, 17), fetch=window_fetch(filings), send=sender,
    )
    assert len(first.delivered) == 5 and not first.checkpoint_advanced
    path = tmp_path / "state.json"
    save_watchlists([wl], path)
    wl = load_watchlists(path)[0]
    second = await poll_watchlist(
        wl, today=date(2026, 8, 17), fetch=window_fetch(filings), send=sender,
    )
    assert len(second.delivered) == 3
    assert second.checkpoint_advanced
    assert len(sender.sent) == 8


@pytest.mark.asyncio
async def test_delivery_failures_obey_attempt_budget():
    filings = [make_filing(f"r-{i}", red_flags=["rehabilitation"]) for i in range(12)]
    sender = Sender(fail_receipts={f.receipt_no for f in filings})
    wl = make_watchlist()
    result = await poll_watchlist(
        wl, today=date(2026, 7, 17), fetch=window_fetch(filings), send=sender,
    )
    assert len(result.failed) == 5
    assert not result.checkpoint_advanced


@pytest.mark.asyncio
async def test_raising_delivery_does_not_lose_prior_success_or_block_other_company():
    wl = make_watchlist(corp_codes=["00126380", "00999999"])
    filings = [
        make_filing("r-1", red_flags=["rehabilitation"]),
        make_filing("r-2", red_flags=["rehabilitation"]),
        make_filing("r-3", corp_code="00999999", red_flags=["rehabilitation"]),
    ]

    async def fetch(*, corp_code, bgn_de, end_de):
        return [f for f in filings if f.corp_code == corp_code]

    sender = Sender()

    async def send(url, *, title, body):
        if "DART receipt: r-2\n" in body:
            raise RuntimeError("synthetic transport failure")
        return await sender(url, title=title, body=body)

    result = await poll_watchlist(wl, today=date(2026, 7, 17), fetch=fetch, send=send)
    assert result.delivered == ["r-1", "r-3"]
    assert result.failed == ["r-2"]
    assert not result.checkpoint_advanced


@pytest.mark.asyncio
async def test_success_is_saved_before_the_next_delivery(tmp_path):
    wl = make_watchlist()
    path = tmp_path / "state.json"
    filings = [make_filing(f"r-{i}", red_flags=["rehabilitation"]) for i in range(2)]
    sender = Sender()

    async def send(url, *, title, body):
        if sender.sent:
            restored = load_watchlists(path)[0]
            assert restored.delivered_receipts["00126380"] == ["r-0"]
            assert restored.pending_since == "2026-07-10"
        return await sender(url, title=title, body=body)

    result = await poll_watchlist(
        wl, today=date(2026, 7, 17), fetch=window_fetch(filings), send=send,
        persist=lambda: save_watchlists([wl], path),
    )
    assert result.delivered == ["r-0", "r-1"]
    assert load_watchlists(path)[0].last_checked == "2026-07-17"


@pytest.mark.asyncio
async def test_store_failure_stops_further_delivery():
    wl = make_watchlist()
    filings = [make_filing(f"r-{i}", red_flags=["rehabilitation"]) for i in range(2)]
    sender = Sender()

    def fail_after_delivery():
        if sender.sent:
            raise OSError("synthetic disk failure")

    with pytest.raises(OSError, match="disk failure"):
        await poll_watchlist(wl, today=date(2026, 7, 17),
                             fetch=window_fetch(filings), send=sender, persist=fail_after_delivery)
    assert sender.sent == ["r-0"]


@pytest.mark.asyncio
async def test_capacity_is_backpressure_and_never_evicts_live_receipts(monkeypatch):
    import koreanpulse.watchlist as module
    monkeypatch.setattr(module, "MAX_LEDGER_PER_COMPANY", 2)
    wl = make_watchlist(delivered_receipts={"00126380": ["legacy-0", "legacy-1"]})
    sender = Sender()
    result = await poll_watchlist(
        wl, today=date(2026, 7, 17), send=sender,
        fetch=window_fetch([make_filing("new", red_flags=["rehabilitation"])]),
    )
    assert result.errors and not result.checkpoint_advanced
    assert sender.sent == []
    assert wl.delivered_receipts["00126380"] == ["legacy-0", "legacy-1"]
