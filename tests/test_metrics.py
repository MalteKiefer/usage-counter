"""Metrics contain only counts, never request labels or credential material."""

from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.metrics import Counters


def test_isolated_metrics():
    stats = Counters()
    app = FastAPI()

    @app.get("/healthz")
    @app.get("/ok")
    def ok():
        return {}

    with TestClient(stats.wrap(app)) as web:
        assert web.get("/healthz").status_code == 200
        assert web.get("/ok?identity=testperson").status_code == 200
        assert web.get("/metrics").status_code == 404
    metrics = TestClient(stats.serve)
    assert metrics.get("/other").status_code == 404
    assert metrics.post("/metrics").status_code == 404
    payload = metrics.get("/metrics").text
    assert "testperson" not in payload
    assert 'usage_http_requests_total{status="2xx"} 1' in payload
    assert 'usage_http_requests_total{status="4xx"} 1' in payload
