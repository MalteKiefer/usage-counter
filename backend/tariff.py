"""Conservative proposals from German utility contracts, never automatic tariff changes."""

import re
import unicodedata
from datetime import date
from itertools import pairwise

from .rules import KWH_KINDS

UNITS = {
    **{kind: {"kwh"} for kind in (*KWH_KINDS, "gas")},
    "water": {"m3", "m^3"},
    "pellets": {"kg"},
    "firewood": {"rm", "raummeter"},
}
AMOUNT = r"(?<![\d.,+\-])([-+]?(?:\d{1,3}(?:[. ]\d{3}){1,3}(?:,\d{1,6})?|\d{1,8}(?:[.,]\d{1,6})?))(?![\d.,])"
PRICE_UNIT = r"(euro|eur|€|cent|ct)\s*\.?\s*(?:(?:/|\bpro\b|\bje\b)\s*(kwh|m\^?3|kg|rm|raummeter|monat|jahr|a|monatlich|jährlich)|(monatlich|jährlich))\b"
PRICE = re.compile(AMOUNT + r"\s*" + PRICE_UNIT)
REVERSED = re.compile(PRICE_UNIT + r"\s*\)?\s*:?\s*" + AMOUNT + r"(?!\s+\d)")
WASTE = re.compile("abwasser|schmutzwasser|kanalgebühr")
SUPPLY = re.compile(
    "arbeitspreis|verbrauchspreis|mengenpreis|trinkwasser|frischwasser|wasserpreis|kwh-preis|einheitspreis|einzelpreis"
)
EXPORT = re.compile(r"einspeise(?:vergütung|tarif|preis)")
BASE = re.compile("grundpreis|grundgebühr|bereitstellungspreis|zählergebühr")
OTHER = re.compile(
    r"\b(?:netto(?:preis)?|net|zzgl|abschlag|bonus|rabatt|discount|kumuliert|vorjahr|gutschrift|teilsumme|"
    r"niederschlagswasser|bisherig(?:e|er|en|es))\b|\bohne\s+(?:mwst|mehrwertsteuer|umsatzsteuer)"
)
START = r"(?:gültig\s+ab|wirksam\s+ab|(?:liefer|vertrags|tarif)beginn)"
DATE = re.compile(r"\b" + START + r"\s*:?\s*(\d{4}-\d\d-\d\d|\d{1,2}\.\s*\d{1,2}\.\s*\d{4})(?!\d)")
CALORIFIC = r"kwh\s*/\s*m\^?3\b"
GAS = (
    ("calorificValue", re.compile(r"\bbrennwert\s*:?\s*" + AMOUNT + r"\s*" + CALORIFIC), 1, 25),
    (
        "calorificValue",
        re.compile(r"\bbrennwert\s*\(?" + CALORIFIC + r"\)?\s*:?\s*" + AMOUNT + r"(?!\s+\d)"),
        1,
        25,
    ),
    ("conditionNumber", re.compile(r"\bzustandszahl\s*:?\s*" + AMOUNT + r"(?!\s*[%‰]|\s+\d)"), 0.1, 2),
)


def number(raw):
    if re.fullmatch(r"\+?[1-9]\d{0,2}\.\d{3}", raw):
        return None
    raw = raw.replace(" ", "")
    if "," in raw or raw.count(".") > 1:
        raw = raw.replace(".", "").replace(",", ".")
    return float(raw)


def prices(line, kind):
    wastewater = WASTE.search(line)
    # Import and export rates often appear on the same statement.
    supply = (EXPORT if kind == "feedin" else SUPPLY).search(line)
    if OTHER.search(line) or wastewater and (kind != "water" or supply):
        return
    matches = PRICE.findall(line) or [
        (amount, currency, unit, period) for currency, unit, period, amount in REVERSED.findall(line)
    ]
    for amount, currency, unit, period in matches:
        raw = number(amount)
        if raw is None or raw < 0:
            continue
        euros = raw / 100 if currency in {"cent", "ct"} else raw
        unit = unit or period
        if unit in {"monat", "monatlich", "jährlich", "jahr", "a"} and kind != "feedin" and BASE.search(line):
            yield (
                "wastewaterAnnualBasePrice" if wastewater else "annualBasePrice",
                euros * (12 if unit.startswith("monat") else 1),
            )
        if unit in UNITS[kind] and (supply or wastewater):
            yield (
                "wastewaterPricePerM3" if wastewater else "pricePerKwh" if kind == "gas" else "pricePerUnit",
                euros,
            )


def suggestions(text, kind):
    if kind not in UNITS:
        return {}
    choices = {}
    lines = [" ".join(line.split()) for line in text[: 96 * 1024].replace("\f", "\n\n").splitlines()] + [""]
    for excerpt, following in pairwise(lines):
        if not excerpt or len(excerpt) > 220:
            continue
        lower = excerpt.lower()
        if (
            re.match(r"\d", following)
            and not re.search(r"\d", excerpt)
            and (
                any(label.search(lower) for label in (WASTE, SUPPLY, BASE, EXPORT))
                or re.search(r"(?:brennwert|zustandszahl|" + START + r")\s*:?$", lower)
            )
        ):
            excerpt += " " + following
        if len(excerpt) > 220:
            continue
        line = unicodedata.normalize("NFKC", excerpt).lower().replace("\u00ad", "")

        def add(key, value, excerpt=excerpt):
            if isinstance(value, float):
                value = round(value, 8)
            choices.setdefault(key, {}).setdefault(value, {"value": value, "excerpt": excerpt})

        for key, value in prices(line, kind):
            if value <= (100 if key == "pricePerKwh" else 100000):
                add(key, value)
        if not re.search(r"\b(?:preisgarantie|preisbindung)\b", line):
            for raw in DATE.findall(line):
                try:
                    value = date(*map(int, reversed(raw.split(".")))) if "." in raw else date.fromisoformat(raw)
                    add("validFrom", value.isoformat())
                except ValueError:
                    pass
        if kind == "gas":
            for key, pattern, low, high in GAS:
                for raw in pattern.findall(line):
                    val = number(raw)
                    if val is not None and low <= val <= high:
                        add(key, val)
    return {key: next(iter(values.values())) for key, values in choices.items() if len(values) == 1}
