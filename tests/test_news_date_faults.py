"""Malformed publisher dates cannot break a whole synthetic RSS response."""
from datetime import datetime, timezone

import httpx
import pytest

import koreanpulse.news as news


AT = datetime(2026, 10, 23, 1, 2, 3, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def fixed_fallback(monkeypatch):
    class FixedDate(datetime):
        @classmethod
        def now(cls, tz=None):
            return AT if tz else AT.replace(tzinfo=None)
    monkeypatch.setattr(news, "datetime", FixedDate)


@pytest.mark.parametrize("offset", ["+24:00", "-99:00", "+09:99", "-09:60", "+0999"])
def test_invalid_numeric_timezone_uses_existing_utc_fallback(offset):
    assert news._parse_pub_date(f"Fri, 23 Oct 2026 10:00:00 {offset}") == AT


@pytest.mark.asyncio
async def test_one_bad_offset_does_not_remove_valid_articles_or_fail_the_query():
    payload = b'''<rss><channel>
      <item><title>Valid semiconductor news</title><link>https://example.invalid/valid</link>
        <pubDate>Thu, 22 Oct 2026 10:00:00 +0900</pubDate></item>
      <item><title>Malformed publisher date</title><link>https://example.invalid/bad</link>
        <pubDate>Fri, 23 Oct 2026 10:00:00 +99:00</pubDate></item>
    </channel></rss>'''
    requests = []

    def handle(request):
        requests.append(request)
        return httpx.Response(200, content=payload)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
        articles = await news.fetch_industry_news(source_keys=["koreaherald"], client=client)
    assert len(requests) == 1
    assert {a.url for a in articles} == {"https://example.invalid/valid", "https://example.invalid/bad"}
    assert next(a for a in articles if a.url.endswith("/valid")).published_at == datetime(
        2026, 10, 22, 1, tzinfo=timezone.utc)
    assert all(a.published_at.tzinfo is not None for a in articles)
