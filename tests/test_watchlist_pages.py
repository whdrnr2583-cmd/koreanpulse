"""Complete-window polling with a synthetic DART HTTP transport only."""
from datetime import date

import httpx
import pytest

import koreanpulse.dart as dart
from koreanpulse.watchlist import Watchlist, poll_watchlist


@pytest.fixture(autouse=True)
def isolated_dart(monkeypatch):
    monkeypatch.setenv("DART_API_KEY", "synthetic-not-a-real-key")
    monkeypatch.setattr(dart, "_daily_count", 0)
    monkeypatch.setattr(dart, "_daily_window_kst", "")

    async def acquire(**kwargs):
        pass
    monkeypatch.setattr(dart._throttle, "acquire", acquire)


def row(number, *, material=False):
    return {
        "corp_code": "00126380", "corp_name": "Synthetic company",
        "report_nm": "회생절차 개시신청" if material else "정기주주총회 소집공고",
        "rcept_no": f"20260715{number:06d}", "rcept_dt": "20260715",
    }


def response(number, total=101):
    return {
        "status": "000", "page_no": number, "total_count": total,
        "total_page": (total + 99) // 100,
        "list": [row(i, material=(i == 100))
                 for i in range((number - 1) * 100, min(number * 100, total))],
    }


async def poll_response(handler):
    sent = []
    requests = []

    def handle(request):
        requests.append(request)
        return handler(int(request.url.params["page_no"]))

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
        async def fetch(**kwargs):
            return await dart.list_all_filings(**kwargs, client=client)

        async def send(url, *, title, body):
            from koreanpulse.alerts import AlertResult, Channel
            sent.append(body)
            return AlertResult(ok=True, channel=Channel.DISCORD, status_code=204)

        wl = Watchlist("w", "synthetic@example.invalid", ["00126380"],
                       "https://example.invalid", last_checked="2026-07-15")
        result = await poll_watchlist(wl, today=date(2026, 7, 17), fetch=fetch, send=send)
    return wl, result, sent, requests


@pytest.mark.asyncio
async def test_only_material_receipt_on_second_page_is_delivered():
    wl, result, sent, requests = await poll_response(
        lambda n: httpx.Response(200, json=response(n)))
    assert len(requests) == 2
    assert result.delivered == ["20260715000100"]
    assert len(sent) == 1 and result.checkpoint_advanced
    assert wl.last_checked == "2026-07-17"


@pytest.mark.asyncio
@pytest.mark.parametrize("fault", [
    "http", "empty", "missing_total", "missing_pages", "wrong_page", "changed_total",
    "duplicate", "malformed", "non_list", "no_result", "wrong_company", "page_budget",
    "missing_date", "invalid_date", "missing_title",
])
async def test_incomplete_page_never_delivers_or_advances(fault):
    def handle(number):
        data = response(number, total=2001 if fault == "page_budget" else 101)
        if number == 2 or fault in {"missing_total", "missing_pages"}:
            if fault == "http":
                return httpx.Response(503)
            if fault == "empty":
                data["list"] = []
            if fault == "missing_total":
                data.pop("total_count")
            if fault == "missing_pages":
                data.pop("total_page")
            if fault == "wrong_page":
                data["page_no"] = 1
            if fault == "changed_total":
                data["total_count"] = 102
            if fault == "duplicate":
                data["list"] = [row(0, material=True)]
            if fault == "malformed":
                data["list"] = [{"report_nm": "missing receipt"}]
            if fault == "non_list":
                data["list"] = {}
            if fault == "no_result":
                data = {"status": "013"}
            if fault == "wrong_company":
                data["list"][0]["corp_code"] = "00999999"
            if fault == "missing_date":
                data["list"][0].pop("rcept_dt")
            if fault == "invalid_date":
                data["list"][0]["rcept_dt"] = "20260230"
            if fault == "missing_title":
                data["list"][0].pop("report_nm")
        return httpx.Response(200, json=data)

    wl, result, sent, requests = await poll_response(handle)
    assert result.errors and not result.checkpoint_advanced
    assert sent == [] and result.delivered == []
    assert wl.last_checked == "2026-07-15"
    assert len(requests) <= 2


@pytest.mark.asyncio
async def test_empty_complete_window_can_advance():
    wl, result, sent, requests = await poll_response(
        lambda n: httpx.Response(200, json={"status": "013"}))
    assert not result.errors and result.checkpoint_advanced
    assert len(requests) == 1 and sent == []


@pytest.mark.asyncio
async def test_public_single_page_contract_stays_single_page():
    requests = []

    def handle(request):
        requests.append(request)
        return httpx.Response(200, json=response(1))

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
        rows = await dart.list_filings(corp_code="00126380", bgn_de="20260714",
                                       end_de="20260717", client=client)
    assert len(rows) == 100 and len(requests) == 1
