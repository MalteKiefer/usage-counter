"""Bounded public German heating oil and household gas comparisons, in EUR."""

import asyncio
import io
import json
import logging
import math
import re
import struct
import zlib
from datetime import UTC, datetime, timedelta
from typing import Literal
from urllib.parse import urlencode
from zipfile import ZIP_DEFLATED, ZIP_STORED, BadZipFile, ZipFile

import httpx2
from fastapi import APIRouter, Request
from lxml import etree
from pydantic import BaseModel, Field

from .core import now_ms

router = APIRouter(prefix="/api", tags=["Energy prices"])
logger = logging.getLogger(__name__)
DAY = 86_400_000
REFRESH = 6 * 60 * 60 * 1000
RETRY = 15 * 60 * 1000
TIMEOUT = 5
MAX_DOWNLOAD = 128 * 1024
MAX_XML = 256 * 1024
NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
OIL_SOURCE = "https://energy.ec.europa.eu/data-and-analysis/weekly-oil-bulletin_en"
# The Commission updates this workbook in place with each publication.
OIL_DOWNLOAD = "https://energy.ec.europa.eu/document/download/264c2d0f-f161-4ea3-a777-78faae59bea0_en"
GAS_FILTERS = {
    "freq": "S",
    "siec": "G3000",
    "nrg_cons": "GJ20-199",
    "unit": "KWH",
    "tax": "I_TAX",
    "currency": "EUR",
    "geo": "DE",
}
GAS_DOWNLOAD = "https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/nrg_pc_202?" + urlencode(
    {**GAS_FILTERS, "lang": "en", "lastTimePeriod": "4"}
)
GAS_SOURCE = "https://ec.europa.eu/eurostat/databrowser/view/NRG_PC_202/default/table?lang=en"


class Price(BaseModel):
    price: float = Field(
        gt=0, allow_inf_nan=False, description="German reference price in EUR per unit including taxes."
    )
    unit: Literal["l", "kWh"]
    period: str = Field(
        description="Publication date for oil or half year for gas.", examples=["2025-03-03", "2025-S1"]
    )
    source: str
    sourceUrl: str
    stale: bool = False


class Prices(BaseModel):
    oil: Price | None
    gas: Price | None


async def download(url, transport):
    async with (
        asyncio.timeout(TIMEOUT),
        httpx2.AsyncClient(
            transport=transport,
            timeout=TIMEOUT,
            trust_env=False,
            follow_redirects=False,
            headers={"Accept-Encoding": "identity"},
        ) as client,
        client.stream("GET", url) as response,
    ):
        response.raise_for_status()
        if response.headers.get("content-encoding", "identity").lower() != "identity":
            raise ValueError("Unsupported price feed encoding")
        if int(response.headers.get("content-length", 0)) > MAX_DOWNLOAD:
            raise ValueError("Oversized price feed")
        result = bytearray()
        async for part in response.aiter_bytes(chunk_size=8192):
            if len(result) + len(part) > MAX_DOWNLOAD:
                raise ValueError("Oversized price feed")
            result.extend(part)
        return bytes(result)


def workbook(data):
    wanted = {
        "xl/workbook.xml": "workbook",
        "xl/sharedStrings.xml": "sst",
        "xl/worksheets/sheet1.xml": "worksheet",
    }
    documents = {}
    with ZipFile(io.BytesIO(data)) as book:
        if len(book.infolist()) > 64:
            raise ValueError("Unexpected workbook")
        for entry in book.infolist():
            name = wanted.get(entry.filename)
            if name is None:
                continue
            if (
                name in documents
                or entry.compress_type not in (ZIP_STORED, ZIP_DEFLATED)
                or entry.file_size > MAX_XML
                or entry.flag_bits & 1
            ):
                raise ValueError("Invalid workbook member")
            with book.open(entry) as stream:
                raw = stream.read(MAX_XML + 1)
            if len(raw) > MAX_XML or re.search(r"<!\s*(DOCTYPE|ENTITY)", raw.decode("utf-8"), re.IGNORECASE):
                raise ValueError("Invalid workbook XML")
            parser = etree.XMLParser(
                encoding="UTF-8",
                resolve_entities=False,
                no_network=True,
                load_dtd=False,
                recover=False,
                huge_tree=False,
            )
            root = etree.fromstring(raw, parser)
            if root.tag != NS + name or root.getroottree().docinfo.doctype:
                raise ValueError("Unexpected workbook format")
            documents[name] = root
    return documents


def rich_text(node):
    return "".join(part.text or "" for part in node.iter(NS + "t")).strip()


def cell_value(cell, strings):
    kind = cell.get("t")
    if kind == "inlineStr":
        return rich_text(cell)
    value = (cell.findtext(NS + "v") or "").strip()
    if kind == "s" and value.isascii() and value.isdigit():
        return strings[int(value)]
    if kind in (None, "n") and value:
        return float(value)
    return None


def oil_price(data, now):
    documents = workbook(data)
    book = documents["workbook"]
    if len(list(book.iter(NS + "sheet"))) != 1:
        raise ValueError("Expected one oil worksheet")
    strings = [rich_text(node) for node in documents["sst"].iter(NS + "si")] if "sst" in documents else []
    cells = {}
    for cell in documents["worksheet"].iter(NS + "c"):
        ref = cell.get("r")
        if not ref or ref in cells:
            raise ValueError("Ambiguous cell reference")
        cells[ref] = cell_value(cell, strings)
    headings = [
        ref[:-1]
        for ref, value in cells.items()
        if re.fullmatch(r"[A-Z]+1", ref)
        and isinstance(value, str)
        and re.search(r"\bHeating gas oil\b", value, re.IGNORECASE)
    ]
    germany = [ref[1:] for ref, value in cells.items() if re.fullmatch(r"A[0-9]+", ref) and value == "Germany"]
    if (
        cells.get("A1") != "in EUR"
        or len(germany) != 1
        or len(headings) != 1
        or cells.get(headings[0] + "2") != "1000 l"
    ):
        raise ValueError("German oil series unavailable")
    price = cells[headings[0] + germany[0]]
    serial = cells["A2"]
    if not isinstance(price, float) or not math.isfinite(price) or price <= 0:
        raise ValueError("Invalid oil price")
    # The bulletin uses either an ISO calendar date or an Excel day number.
    if isinstance(serial, str) and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", serial):
        date = datetime.fromisoformat(serial).replace(tzinfo=UTC)
    elif isinstance(serial, float) and serial.is_integer() and 0 <= serial < 3_000_000:
        props = book.find(NS + "workbookPr")
        alternate = props is not None and props.get("date1904") in ("1", "true")
        epoch = datetime(1904, 1, 1, tzinfo=UTC) if alternate else datetime(1899, 12, 30, tzinfo=UTC)
        date = epoch + timedelta(days=int(serial))
    else:
        raise ValueError("Invalid publication date")
    day = int(date.timestamp() * 1000)
    if date.year < 2000 or day > now:
        raise ValueError("Unexpected oil publication period")
    quote = Price(
        price=price / 1000,
        unit="l",
        period=date.date().isoformat(),
        source="European Commission · Weekly Oil Bulletin",
        sourceUrl=OIL_SOURCE,
    )
    return quote, day + 21 * DAY


def gas_price(data, now):
    values = json.loads(data)
    size = values["size"]
    dimensions = values["dimension"]
    if (
        values["id"] != [*GAS_FILTERS, "time"]
        or size[:-1] != [1] * len(GAS_FILTERS)
        or type(size[-1]) is not int
        or size[-1] < 1
    ):
        raise ValueError("Unexpected Eurostat dimensions")
    for field, code in GAS_FILTERS.items():
        if dimensions[field]["category"]["index"] != {code: 0}:
            raise ValueError("Unexpected Eurostat series")
    prices = values["value"]
    for period, index in sorted(dimensions["time"]["category"]["index"].items(), reverse=True):
        if not re.fullmatch(r"20[0-9]{2}-S[12]", period) or type(index) is not int or not 0 <= index < size[-1]:
            continue
        year = int(period[:4])
        end = datetime(year, 7, 1, tzinfo=UTC) if period.endswith("1") else datetime(year + 1, 1, 1, tzinfo=UTC)
        cutoff = int(end.timestamp() * 1000)
        if isinstance(prices, dict):
            price = prices.get(str(index))
        else:
            price = prices[index] if index < len(prices) else None
        if cutoff > now or type(price) not in (float, int) or not math.isfinite(price) or price <= 0:
            continue
        return Price(
            price=price, unit="kWh", period=period, source="Eurostat", sourceUrl=GAS_SOURCE
        ), cutoff + 365 * DAY
    raise ValueError("Eurostat has no complete German gas observation")


class Feed:
    """One refresh at a time per source. Never replace a newer quote with an older one."""

    def __init__(self, name, url, parse):
        self.name, self.url, self.parse = name, url, parse
        self.lock = asyncio.Lock()
        self.quote = None
        self.last_success = None
        self.next_attempt = self.stale_at = 0
        self.failed = False

    async def current(self, transport, now):
        async with self.lock:
            if now() >= self.next_attempt:
                try:
                    raw = await download(self.url, transport)
                    quote, stale_at = await asyncio.to_thread(self.parse, raw, now())
                    if self.quote and quote.period < self.quote.period:
                        raise ValueError("Older publication")
                    self.quote, self.stale_at = quote, stale_at
                    self.failed = False
                    self.last_success = now()
                    self.next_attempt = self.last_success + REFRESH
                except (
                    httpx2.HTTPError,
                    OSError,
                    BadZipFile,
                    zlib.error,
                    struct.error,
                    etree.XMLSyntaxError,
                    ValueError,
                    LookupError,
                    ArithmeticError,
                    TypeError,
                    AttributeError,
                    RecursionError,
                ):
                    # Each feed may change format or fail independently. Never log upstream contents.
                    self.failed = True
                    self.next_attempt = now() + RETRY
                stale = self.failed or now() >= self.stale_at
                logger.log(
                    logging.WARNING if stale else logging.INFO,
                    json.dumps(
                        {
                            "event": "prices.refresh",
                            "source": self.name,
                            "period": self.quote.period if self.quote else None,
                            "lastSuccess": self.last_success,
                            "stale": stale,
                            "failed": self.failed,
                        }
                    ),
                )
            if self.quote is None:
                return None
            return self.quote.model_copy(update={"stale": self.failed or now() >= self.stale_at})


class EnergyReader:
    def __init__(self, transport=None, now=now_ms):
        self.transport, self.now = transport, now
        self.oil = Feed("oil", OIL_DOWNLOAD, oil_price)
        self.gas = Feed("gas", GAS_DOWNLOAD, gas_price)

    async def read(self):
        oil, gas = await asyncio.gather(
            self.oil.current(self.transport, self.now), self.gas.current(self.transport, self.now)
        )
        return Prices(oil=oil, gas=gas)


@router.get("/energy-prices", response_model=Prices)
async def energy_prices(request: Request):
    """Return the latest German references. A missing feed is null, a failed refresh marks its last price stale."""
    if not hasattr(request.app.state, "energy_reader"):
        request.app.state.energy_reader = EnergyReader()
    return await request.app.state.energy_reader.read()
