"""German tariff proposals must remain conservative and traceable to their source."""

import pytest

from backend.tariff import suggestions


def values(kind, text):
    return {key: item["value"] for key, item in suggestions(text, kind).items()}


def test_gross_power_rate_monthly_base_and_excerpts():
    assert suggestions(
        "Arbeitspreis brutto   35,23 ct/kWh\nGrundpreis 12,50 €/Monat\nGültig ab 1.6.2026", "power"
    ) == {
        "pricePerUnit": {"value": 0.3523, "excerpt": "Arbeitspreis brutto 35,23 ct/kWh"},
        "annualBasePrice": {"value": 150, "excerpt": "Grundpreis 12,50 €/Monat"},
        "validFrom": {"value": "2026-06-01", "excerpt": "Gültig ab 1.6.2026"},
    }


def test_wraps_ocr_lines_and_handles_explicit_unit_before_amount():
    parsed = suggestions(
        "Grundpreis (€/Jahr): 127,25\nArbeitspreis\n34,70 ct / kWh\nLieferbeginn: 2026-04-01", "power"
    )
    assert parsed["annualBasePrice"] == {"value": 127.25, "excerpt": "Grundpreis (€/Jahr): 127,25"}
    assert parsed["pricePerUnit"] == {"value": 0.347, "excerpt": "Arbeitspreis 34,70 ct / kWh"}
    assert parsed["validFrom"]["value"] == "2026-04-01"


def test_distinguishes_drinking_water_wastewater_and_base_rates():
    assert values(
        "water",
        """Trinkwasser 2,35 €/m³
        Wasser-Grundgebühr 51,20 Euro pro Jahr
        Schmutzwassergebühr 2,19 EUR/m3
        Abwasser-Grundpreis 21,90 Euro pro Jahr
        Abwasser 189,00 EUR/Jahr
        Niederschlagswasser 1,47 €/m²""",
    ) == {
        "pricePerUnit": 2.35,
        "annualBasePrice": 51.2,
        "wastewaterPricePerM3": 2.19,
        "wastewaterAnnualBasePrice": 21.9,
    }


def test_explicit_gas_inputs_only():
    assert values(
        "gas",
        """Arbeitspreis 8,69 ct/kWh
        Brennwert (kWh/m³) 11,234
        Zustandszahl 0,95
        Umrechnungsfaktor 10,672 kWh/m³""",
    ) == {
        "pricePerKwh": 0.0869,
        "calorificValue": 11.234,
        "conditionNumber": 0.95,
    }
    assert values("gas", "Brennwert 11,25\nUmrechnungsfaktor 0,95\nZustandszahl 1,25 %") == {}
    assert values("gas", "Brennwert (kWh/m³) 11,25 9,23\nZustandszahl 0,95 0,91") == {}


@pytest.mark.parametrize(
    ("kind", "text", "expected"),
    [
        ("pellets", "Einheitspreis 0,39 €/kg", {"pricePerUnit": 0.39}),
        ("firewood", "Einheitspreis 120 Euro je Raummeter", {"pricePerUnit": 120}),
        ("firewood", "Einheitspreis 120 Euro je m³", {}),
        ("power", "Abwasser 2,19 EUR/m3\nArbeitspreis 0,39 €/kg", {}),
        ("oil", "Arbeitspreis 1,23 €/l", {}),
    ],
)
def test_meter_units(kind, text, expected):
    assert values(kind, text) == expected


def test_conflicting_prices_and_dates_are_left_blank():
    assert values(
        "power",
        """Arbeitspreis 29,60 ct/kWh 35,23 ct/kWh
        Grundpreis 12,50 €/Monat
        Grundpreis 150 €/Jahr
        Gültig ab 01.01.2026
        Vertragsbeginn 01.03.2026""",
    ) == {"annualBasePrice": 150}
    assert values("power", "Arbeitspreis (ct/kWh) 29,60 35,23") == {}


def test_ignores_net_prices_old_rates_discounts_and_advance_payments():
    assert values(
        "power",
        """Arbeitspreis netto 29,60 ct/kWh
        Bisheriger Arbeitspreis 19,60 ct/kWh
        Arbeitspreis brutto 35,23 ct/kWh
        Grundpreis 12,50 Euro monatlich zzgl. MwSt.
        Monatlicher Abschlag 120 €/Monat
        Rabatt auf Grundpreis 15 €/Jahr""",
    ) == {"pricePerUnit": 0.3523}


def test_rejects_noncalendar_dates_ambiguous_values_and_outliers():
    assert (
        values(
            "gas",
            """Vertragsbeginn 29.02.2026
        Preisgarantie gültig ab 01.01.2026
        Arbeitspreis -1,32 €/kWh
        Grundpreis 1.200 €/Jahr
        Arbeitspreis 125 €/kWh
        Zustandszahl 25""",
        )
        == {}
    )
    assert values("gas", "Grundpreis 1.250,20 €/Jahr\nTarifbeginn 29.02.2024") == {
        "annualBasePrice": 1250.2,
        "validFrom": "2024-02-29",
    }


def test_respects_excerpt_page_and_text_boundaries():
    assert values("power", "Arbeitspreis " + "x" * 220 + " 35 ct/kWh") == {}
    assert values("power", "x" * (96 * 1024) + "\nArbeitspreis 35 ct/kWh") == {}
    assert values("power", "Arbeitspreis\f35 ct/kWh") == {}
