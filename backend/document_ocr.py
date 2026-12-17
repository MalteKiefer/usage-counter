"""Conservative document proposals derived from labelled lines. The worker has no database access."""

import re
import unicodedata
from datetime import date
from decimal import Decimal

from . import tariff
from .rules import KWH_KINDS, MAX_VALUE

DOCUMENT_UNITS = {
    **dict.fromkeys(KWH_KINDS, "kWh"),
    "gas": "kWh",
    "water": "m³",
    "pellets": "kg",
    "firewood": "rm",
    "oil": "l",
    "lpg_l": "l",
    "lpg_kg": "kg",
}
UNITS = {
    "l": ("l", 1),
    "liter": ("l", 1),
    "litre": ("l", 1),
    "kwh": ("kWh", 1),
    "mwh": ("kWh", 1000),
    "m3": ("m³", 1),
    "m^3": ("m³", 1),
    "kg": ("kg", 1),
    "t": ("kg", 1000),
    "tonnen": ("kg", 1000),
    "tonne": ("kg", 1000),
    "rm": ("rm", 1),
    "raummeter": ("rm", 1),
}
PROVIDER = re.compile(
    r"^(?:anbieter|lieferant|versorger|energieversorger|(?:strom|energie|gas|wasser)lieferant|"
    r"vertragspartner|rechnungssteller|aussteller|provider|supplier|vendor)(?:\s*:\s*|\s+)(.+)$",
    re.IGNORECASE,
)
COMPANY = re.compile(r"^[\wÄÖÜäöüß .,&'()/+-]{2,100}\s(?:GmbH(?: & Co\.? KG)?|AG|eG|SE|KG|Ltd\.?)$")
DATE = r"\s*:?\s*(\d{4}-\d\d-\d\d|\d{1,2}\.\s*\d{1,2}\.\s*\d{4})(?!\d)"
DATES = {
    "invoiceDate": re.compile(r"\b(?:rechnungsdatum|rechnung vom|invoice date)" + DATE),
    "deliveryDate": re.compile(
        r"\b(?:lieferdatum|liefertag|lieferung (?:am|vom)|datum der lieferung|delivery date)" + DATE
    ),
}
MONEY = r"(eur|€|euro|usd|gbp|chf|sek|pln)"
TOTAL = re.compile(
    r"^(?:rechnungsbetrag|gesamtbetrag|rechnungssumme|gesamtsumme|bruttobetrag|endbetrag|"
    r"gesamt(?:kosten|preis)?|summe brutto|brutto gesamt|invoice total|total(?: amount)?)"
    r"(?:\s*\(?brutto\)?)?\s*:?\s*(?:"
    + tariff.AMOUNT
    + r"\s*"
    + MONEY
    + "|"
    + MONEY
    + r"\s*"
    + tariff.AMOUNT
    + r")$"
)
UNIT = "(" + "|".join(re.escape(u) for u in UNITS) + r")\b"
FUELS = {
    "power": "stromverbrauch|netzbezug",
    "heatpump": "wärmepumpenstrom|stromverbrauch(?: wärmepumpe)?",
    "heat_output": "wärmemenge|wärmeertrag(?: wärmepumpe)?",
    "pv": "pv[ -]?erzeugung|photovoltaikertrag|stromerzeugung",
    "feedin": "(?:netz)?einspeisung|eingespeiste (?:energie|strommenge)",
    "solarthermal": "solar(?:wärme|ertrag)|wärmeertrag(?: solarthermie)?",
    "water": "wasserverbrauch",
    "gas": "gasverbrauch",
    "oil": "heizöl(?: el)?(?: schwefelarm)?",
    "lpg_l": "flüssiggas",
    "lpg_kg": "flüssiggas",
    "pellets": "(?:holz)?pellets",
    "firewood": "scheitholz|brennholz",
}
# On combined bills, a consumption line is not an export or generation measurement.
CONSUMPTION = (
    r"(?:liefer|verbrauchs|abrechnungs|gesamt)?menge|gelieferte menge|(?:gesamt)?verbrauch|"
    r"lieferung|consumption|quantity|delivered quantity|"
)
QTY = {
    kind: re.compile(
        r"^(?:"
        + ("" if kind in {"feedin", "pv", "heat_output", "solarthermal"} else CONSUMPTION)
        + label
        + r")\s*:?\s*"
        + tariff.AMOUNT
        + r"\s*"
        + UNIT
    )
    for kind, label in FUELS.items()
}
PRICE = re.compile(
    r"^(?:einzelpreis|einheitspreis|heizölpreis|literpreis|preis|unit price)(?: brutto)?\s*:?\s*"
    + tariff.AMOUNT
    + r"\s*"
    + MONEY
    + r"\s*(?:/|je|pro)\s*(100\s*)?"
    + UNIT
    + "$"
)


def currency(code):
    return "EUR" if code in {"€", "euro"} else code.upper()


def valid_provider(name):
    return (
        2 <= len(name) <= 120
        and name.isprintable()
        and any(c.isalpha() for c in name)
        and not re.search(r"[<>@]|https?://", name, re.IGNORECASE)
    )


def suggestions(text, kind):
    expected = DOCUMENT_UNITS[kind]
    proposals = tariff.suggestions(text, kind)
    choices = {}

    def add(key, value, excerpt):
        choices.setdefault(key, {}).setdefault(value, excerpt)

    for i, raw in enumerate(text[: 96 * 1024].splitlines()):
        excerpt = " ".join(raw.split())
        if not excerpt or len(excerpt) > 220:
            continue
        if supplier := PROVIDER.fullmatch(excerpt):
            if valid_provider(supplier[1]):
                add("provider", supplier[1], excerpt)
            continue
        if i < 6 and COMPANY.fullmatch(excerpt) and valid_provider(excerpt):
            add("company", excerpt, excerpt)
        line = unicodedata.normalize("NFKC", excerpt).lower().replace("\u00ad", "")
        for field, regex in DATES.items():
            for value in regex.findall(line):
                try:
                    day = (
                        date(*map(int, reversed(value.split(".")))) if "." in value else date.fromisoformat(value)
                    )
                except ValueError:
                    continue
                add(field, day.isoformat(), excerpt)
        if tariff.OTHER.search(line):
            continue
        if total := TOTAL.fullmatch(line):
            paid = tariff.number(total[1] or total[4])
            if paid is not None and 0 <= paid <= MAX_VALUE and paid == round(paid, 2):
                add("total", paid, excerpt)
                add("currency", currency(total[2] or total[3]), excerpt)
        if quantity := QTY[kind].match(line):
            unit, factor = UNITS[quantity[2]]
            value = tariff.number(quantity[1])
            if unit == expected and value is not None and 0 < value * factor <= MAX_VALUE:
                add("quantity", round(value * factor, 8), excerpt)
                add("unit", unit, excerpt)
        if expected in {"l", "kg", "rm"} and (price := PRICE.fullmatch(line)):
            unit, factor = UNITS[price[4]]
            amount = tariff.number(price[1])
            if unit == expected and amount is not None and 0 <= amount <= MAX_VALUE:
                add("unitPrice", round(amount / factor / (100 if price[3] else 1), 8), excerpt)
                add("unit", unit, excerpt)
                add("currency", currency(price[2]), excerpt)

    if "provider" not in choices and "company" in choices:
        choices["provider"] = choices["company"]
    for field, options in choices.items():
        if field != "company" and len(options) == 1:
            value, excerpt = next(iter(options.items()))
            proposals[field] = {"value": value, "excerpt": excerpt}
    if "currency" not in proposals:
        proposals.pop("total", None)
        proposals.pop("unitPrice", None)
    # A utility bill can include standing charges, sewage, taxes and credits. Never
    # infer its tariff from the invoice total. A delivery can show its all-in cost.
    if (
        expected in {"l", "kg", "rm"}
        and "quantity" in proposals
        and "total" in proposals
        and "unitPrice" not in choices
    ):
        quantity = proposals["quantity"]["value"]
        total = proposals["total"]["value"]
        rate = Decimal(str(total)) / Decimal(str(quantity))
        if rate <= MAX_VALUE:
            proposals["unitPrice"] = {
                "value": round(float(rate), 8),
                "excerpt": f"{total} {proposals['currency']['value']} ÷ {quantity} {expected}",
            }
    return proposals
