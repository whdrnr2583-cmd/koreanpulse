"""Regressions found in independent review of the polish branch.

1. An ordinary page boundary (unfiltered query, or an allowlist scan that
   stopped because it already had enough matches) was reported as
   "INCOMPLETE SCAN ... the absence of a match is not conclusive".
2. Concurrent DART requests beyond what the throttle can grant inside its
   2 s timeout failed with a raw `ThrottleTimeout` (a 10-company batch scan
   lost 8 of 10 companies).
3. The DART key leaked into stderr: FastMCP logs a failed tool call with
   its traceback, and the wrapped `httpx.HTTPStatusError` (chained as the
   cause) prints the request URL including `crtfc_key`.
"""
from __future__ import annotations

import asyncio
import traceback
from datetime import date

import httpx
import pytest
from agentprod import Throttle

import koreanpulse.corp_code as corp_code_mod
import koreanpulse.dart as dart_mod
import koreanpulse.server as server_mod
from koreanpulse.corp_code import CorpCodeError, _download_corp_code
from koreanpulse.dart import DartError, list_filings
from koreanpulse.server import (
    monitor_foreign_holders,
    track_korean_filings,
)

from tests.test_server_tools import FakeDart, _f  # shared fakes


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    monkeypatch.delenv("KOREANPULSE_REQUIRE_LICENSE", raising=False)
    monkeypatch.delenv("KOREANPULSE_MAX_SCAN_PAGES", raising=False)

    async def _ok(license_key, *, cost_units=1):
        return None

    monkeypatch.setattr(server_mod, "validate_license_or_raise", _ok)
    dart_mod._daily_count = 0
    dart_mod._daily_window_kst = ""


def _notes(result) -> str:
    return " ".join(result.get("notes", [])) if isinstance(result, dict) else ""


class TestNoFalseIncompleteScan:
    @pytest.mark.asyncio
    async def test_unfiltered_next_page_is_not_incomplete(self, monkeypatch):
        monkeypatch.setattr(server_mod, "list_filings_cached", FakeDart([_f(i) for i in range(40)]))
        result = await track_korean_filings(company_corp_code="00000001", limit=30, translate=False)
        assert result["next_page"] == 2
        assert "INCOMPLETE" not in _notes(result)

    @pytest.mark.asyncio
    async def test_scan_stopped_on_enough_matches_is_not_incomplete(self, monkeypatch):
        monkeypatch.setattr(server_mod, "list_filings_cached",
                            FakeDart([_f(i, filer="블랙록") for i in range(450)]))
        result = await monitor_foreign_holders(translate=False, enrich_holdings=False, limit=5)
        assert result["next_page"] == 2
        assert "INCOMPLETE" not in _notes(result)

    @pytest.mark.asyncio
    async def test_batch_scan_stopped_on_enough_matches_is_not_incomplete(self, monkeypatch):
        rows = [_f(i, corp=c, red_flags=["audit_opinion"]) for c in ("00000001", "00000002")
                for i in range(250)]
        monkeypatch.setattr(server_mod, "list_filings_cached", FakeDart(rows))
        result = await track_korean_filings(
            company_corp_codes=["00000001", "00000002"], material_only=True, limit=5,
            translate=False,
        )
        assert "INCOMPLETE" not in _notes(result)
        assert "more filings exist" in _notes(result)

    @pytest.mark.asyncio
    async def test_real_cap_still_reported(self, monkeypatch):
        monkeypatch.setenv("KOREANPULSE_MAX_SCAN_PAGES", "2")
        rows = [_f(i) for i in range(500)] + [_f(500, filer="블랙록")]
        monkeypatch.setattr(server_mod, "list_filings_cached", FakeDart(rows))
        result = await monitor_foreign_holders(translate=False, enrich_holdings=False)
        assert "INCOMPLETE SCAN" in _notes(result)

    @pytest.mark.asyncio
    async def test_scoped_scan_does_not_suggest_passing_the_corp_code_again(self, monkeypatch):
        monkeypatch.setattr(server_mod, "list_filings_cached", FakeDart([_f(1)]))
        result = await monitor_foreign_holders(
            company_corp_code="00000001", translate=False, enrich_holdings=False
        )
        assert result["filings"] == []
        assert "company_corp_code" not in _notes(result)

    @pytest.mark.asyncio
    async def test_scoped_capped_scan_does_not_suggest_passing_the_corp_code(self, monkeypatch):
        monkeypatch.setenv("KOREANPULSE_MAX_SCAN_PAGES", "1")
        monkeypatch.setattr(server_mod, "list_filings_cached", FakeDart([_f(i) for i in range(150)]))
        result = await monitor_foreign_holders(
            company_corp_code="00000001", translate=False, enrich_holdings=False
        )
        notes = _notes(result)
        assert "INCOMPLETE SCAN" in notes and "company_corp_code" not in notes


def _ok_payload():
    return {"status": "000", "total_count": 1, "list": [
        {"corp_code": "00126380", "corp_name": "삼성전자", "report_nm": "사업보고서",
         "rcept_no": "20260502000123", "rcept_dt": "20260502", "flr_nm": "삼성전자"}]}


class TestConcurrentRequestsQueueInsteadOfFailing:
    @pytest.mark.asyncio
    async def test_burst_beyond_throttle_timeout_all_succeed(self, monkeypatch):
        monkeypatch.setenv("DART_API_KEY", "test_key")
        # 1-token bucket refilling at 40/s with a 0.1 s acquire budget: 20
        # simultaneous acquires cannot all be granted inside the budget.
        monkeypatch.setattr(dart_mod, "_throttle", Throttle(capacity=1, refill_per_sec=40, jitter_ms=(0, 0)))
        monkeypatch.setattr(dart_mod, "_THROTTLE_TIMEOUT_SECONDS", 0.1)

        async def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, json=_ok_payload())

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            results = await asyncio.gather(
                *(list_filings(bgn_de=date(2026, 5, 1), end_de=date(2026, 5, 3), client=client)
                  for _ in range(20)),
                return_exceptions=True,
            )
        assert [r for r in results if isinstance(r, BaseException)] == []


SECRET = "SECRETKEY1234567890abcdefSECRETKEY123456"


def _formatted(exc: BaseException) -> str:
    return "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))


class TestKeyNeverInTraceback:
    @pytest.mark.asyncio
    @pytest.mark.parametrize("status", [403, 404])
    async def test_list_filings_http_error_traceback_has_no_key(self, monkeypatch, status):
        monkeypatch.setenv("DART_API_KEY", SECRET)

        async def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(status, text="nope")

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            with pytest.raises(DartError) as info:
                await list_filings(bgn_de=date(2026, 5, 1), end_de=date(2026, 5, 3), client=client)
        assert SECRET not in _formatted(info.value)

    @pytest.mark.asyncio
    async def test_corp_code_download_http_error_traceback_has_no_key(self, monkeypatch, tmp_path):
        monkeypatch.setenv("DART_API_KEY", SECRET)
        monkeypatch.setattr(corp_code_mod, "CACHE_DIR", tmp_path)
        monkeypatch.setattr(corp_code_mod, "CACHE_FILE", tmp_path / "corpCode.xml")
        real = httpx.AsyncClient

        def factory(*a, **kw):
            kw["transport"] = httpx.MockTransport(lambda r: httpx.Response(403, text="no"))
            return real(*a, **kw)

        monkeypatch.setattr(httpx, "AsyncClient", factory)
        with pytest.raises(CorpCodeError) as info:
            await _download_corp_code()
        assert SECRET not in _formatted(info.value)


class TestThrottleTimeoutIsADartError:
    @pytest.mark.asyncio
    async def test_saturated_limiter_surfaces_as_dart_error(self, monkeypatch):
        monkeypatch.setenv("DART_API_KEY", "test_key")
        monkeypatch.setattr(dart_mod, "_throttle", Throttle(capacity=1, refill_per_sec=1, jitter_ms=(0, 0)))
        monkeypatch.setattr(dart_mod, "_THROTTLE_TIMEOUT_SECONDS", 0.05)

        async def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, json=_ok_payload())

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            await list_filings(bgn_de=date(2026, 5, 1), end_de=date(2026, 5, 3), client=client)
            with pytest.raises(DartError, match="rate limiter"):
                await list_filings(bgn_de=date(2026, 5, 1), end_de=date(2026, 5, 3), client=client)
