import asyncio
import io
import json
from datetime import UTC, datetime
from zipfile import ZIP_DEFLATED, ZipFile

import httpx2
import pytest
from fastapi.testclient import TestClient

from backend import energy
from backend.main import create_app

NOW = int(datetime(2026, 12, 11, 12, tzinfo=UTC).timestamp() * 1000)
NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"


def bulletin(serial=46363, price=1592.90, unit="1000 l", prefix="", alternate=False):
    date_cell = '<c r="A2" t="s"><v>2</v></c>' if isinstance(serial, str) else f'<c r="A2"><v>{serial}</v></c>'
    data = io.BytesIO()
    with ZipFile(data, "w", compression=ZIP_DEFLATED) as book:
        book.writestr(
            "xl/workbook.xml",
            f'<workbook xmlns="{NS}"><workbookPr date1904="{int(alternate)}"/><sheets><sheet name="Oil"/></sheets></workbook>',
        )
        book.writestr(
            "xl/sharedStrings.xml",
            f'{prefix}<sst xmlns="{NS}"><si><t>Heating gas oil Heizöl</t></si><si><t>Germany</t></si><si><t>{serial}</t></si></sst>',
        )
        book.writestr(
            "xl/worksheets/sheet1.xml",
            f"""<worksheet xmlns="{NS}"><sheetData>
            <row r="1"><c r="A1" t="inlineStr"><is><t>in EUR</t></is></c><c r="C1" t="s"><v>0</v></c></row>
            <row r="2">{date_cell}<c r="C2" t="inlineStr"><is><t>{unit}</t></is></c></row>
            <row r="3"><c r="A3" t="inlineStr"><is><t>Austria</t></is></c><c r="C3"><v>1600</v></c></row>
            <row r="4"><c r="A4" t="s"><v>1</v></c><c r="C4"><v>{price}</v></c><c r="D4"><v>2101</v></c></row>
        </sheetData></worksheet>""",
        )
    return data.getvalue()


def test_oil_bulletin_accepts_a_shared_iso_calendar_date():
    quote, expiry = energy.oil_price(bulletin(serial="2026-12-07"), NOW)
    assert quote.period == "2026-12-07" and quote.price == 1.5929
    assert (quote, expiry) == energy.oil_price(bulletin(), NOW)


def eurostat():
    codes = {
        "freq": "S",
        "siec": "G3000",
        "nrg_cons": "GJ20-199",
        "unit": "KWH",
        "tax": "I_TAX",
        "currency": "EUR",
        "geo": "DE",
    }
    dimensions = {field: {"category": {"index": {code: 0}}} for field, code in codes.items()}
    dimensions["time"] = {"category": {"index": {"2025-S1": 0, "2026-S1": 1, "2026-S2": 2}}}
    return {
        "id": [*codes, "time"],
        "dimension": dimensions,
        "size": [1, 1, 1, 1, 1, 1, 1, 3],
        "value": {"0": 0.1216, "1": 0.1156, "2": 99},
    }


class Feeds:
    def __init__(self):
        self.time = NOW
        self.calls = []
        self.oil = bulletin()
        self.gas = eurostat()
        self.reader = energy.EnergyReader(transport=httpx2.MockTransport(self.response), now=lambda: self.time)

    def response(self, request):
        assert request.url.scheme == "https"
        self.calls.append(request.url.host)
        if request.url.host == "energy.ec.europa.eu":
            return self.oil if isinstance(self.oil, httpx2.Response) else httpx2.Response(200, content=self.oil)
        assert request.url.host == "ec.europa.eu"
        assert dict(request.url.params) == {**energy.GAS_FILTERS, "lang": "en", "lastTimePeriod": "4"}
        return httpx2.Response(200, content=json.dumps(self.gas).encode())


def test_energy_endpoint_uses_german_household_series_and_caches(pg_env):
    feeds = Feeds()
    app = create_app(pg_env)
    app.state.energy_reader = feeds.reader
    with TestClient(app, base_url="http://localhost") as client:
        for _ in range(2):
            assert client.get("/api/energy-prices").json() == {
                "oil": {
                    "price": 1.5929,
                    "period": "2026-12-07",
                    "unit": "l",
                    "source": "European Commission · Weekly Oil Bulletin",
                    "sourceUrl": energy.OIL_SOURCE,
                    "stale": False,
                },
                "gas": {
                    "price": 0.1156,
                    "period": "2026-S1",
                    "unit": "kWh",
                    "source": "Eurostat",
                    "sourceUrl": energy.GAS_SOURCE,
                    "stale": False,
                },
            }
    assert len(feeds.calls) == 2


def test_independent_refreshes_backoff_and_older_quotes():
    feeds = Feeds()

    async def scenario():
        await asyncio.gather(*(feeds.reader.read() for _ in range(3)))
        assert len(feeds.calls) == 2
        feeds.time += energy.REFRESH
        feeds.oil = httpx2.Response(302, headers={"Location": "https://example.org"})
        stale = await feeds.reader.read()
        assert stale.oil.stale and stale.oil.price == 1.5929 and not stale.gas.stale
        await feeds.reader.read()
        assert len(feeds.calls) == 4
        feeds.time += energy.RETRY
        feeds.oil = bulletin(serial=46356)
        older = await feeds.reader.read()
        assert older.oil.period == "2026-12-07" and older.oil.stale
        feeds.time += energy.RETRY
        feeds.oil = bulletin()
        assert not (await feeds.reader.read()).oil.stale
        assert len(feeds.calls) == 6

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "data",
    [
        bulletin(unit="1 l"),
        bulletin(serial=46390),
        bulletin(serial="2026-12-17"),
        bulletin(serial="2026-11-31"),
        bulletin(serial="07.12.2026"),
        bulletin(serial="2026-12-07T10:00"),
        bulletin(price="inf"),
        bulletin(prefix="<!DOCTYPE sst []>"),
        bulletin(price=-1),
        bulletin(prefix=" " * (energy.MAX_XML + 1)),
        bytes(energy.MAX_DOWNLOAD + 1),
    ],
)
def test_bad_bulletin_does_not_hide_gas(data):
    feeds = Feeds()
    feeds.oil = data
    prices = asyncio.run(feeds.reader.read())
    assert prices.oil is None and prices.gas.price == 0.1156


def test_missing_gas_observation_and_old_publication():
    feeds = Feeds()
    feeds.oil = bulletin(serial=46363 - 1462 - 30, alternate=True)
    del feeds.gas["value"]["1"]
    prices = asyncio.run(feeds.reader.read())
    assert prices.oil.stale and prices.oil.period == "2026-11-07"
    assert prices.gas.period == "2025-S1" and prices.gas.stale
    feeds = Feeds()
    feeds.gas["dimension"]["nrg_cons"]["category"]["index"] = {"GJ_LT20": 0}
    assert asyncio.run(feeds.reader.read()).gas is None
