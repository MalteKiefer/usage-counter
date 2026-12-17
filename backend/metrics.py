"""Optional Prometheus listener. Never expose metrics through the public API."""

import socket
from threading import Thread

import uvicorn
from starlette.responses import PlainTextResponse


class Counters:
    def __init__(self):
        # The single web event loop writes these fixed slots. Do not retain request data.
        self.requests = [0] * 6

    async def serve(self, scope, receive, send):
        if scope["path"] != "/metrics" or scope["method"] != "GET":
            response = PlainTextResponse("Not found", 404)
        else:
            body = "# TYPE usage_http_requests_total counter\n"
            for code, count in enumerate(self.requests[1:], 1):
                body += f'usage_http_requests_total{{status="{code}xx"}} {count}\n'
            response = PlainTextResponse(body, media_type="text/plain; version=0.0.4")
        await response(scope, receive, send)

    def wrap(self, app):
        async def counted(scope, receive, send):
            if scope["type"] != "http" or scope["path"] == "/healthz":
                return await app(scope, receive, send)

            async def record(message):
                if message["type"] == "http.response.start":
                    self.requests[message["status"] // 100] += 1
                await send(message)

            await app(scope, receive, record)

        return counted


def instrument(app, port):
    metrics = Counters()
    # Bind before starting the API so a conflicting port fails startup.
    listener = socket.create_server(("0.0.0.0", port))
    server = uvicorn.Server(
        uvicorn.Config(
            metrics.serve,
            interface="asgi3",
            lifespan="off",
            access_log=False,
            log_config=None,
            proxy_headers=False,
            ws="none",
            limit_concurrency=8,
            timeout_keep_alive=3,
        )
    )
    Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True).start()
    return metrics.wrap(app)
