"""Vercel ASGI entrypoint for the upstream Engawa MCP server.

The upstream tool implementation is installed from its original GitHub
repository; this file only supplies deployment, authentication and runtime
configuration. It does not modify tea-backend's Express chat service.
"""
from __future__ import annotations

import hmac
import os
from typing import Any

from mcp.server.transport_security import TransportSecuritySettings
from engawa_mcp.server import mcp


class BearerTokenMiddleware:
    """Protect every MCP HTTP request with a server-to-server bearer token."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: dict, receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        expected = os.environ.get("ENGAWA_ACCESS_TOKEN", "")
        headers = {k.lower(): v for k, v in scope.get("headers", [])}
        supplied = headers.get(b"authorization", b"").decode("latin-1")
        valid = bool(expected) and hmac.compare_digest(
            supplied, f"Bearer {expected}"
        )
        if not valid:
            from starlette.responses import JSONResponse

            response = JSONResponse(
                {"error": "Unauthorized"},
                status_code=401 if expected else 503,
            )
            await response(scope, receive, send)
            return

        await self.app(scope, receive, send)


# Vercel terminates TLS and routes requests to this ASGI function.
# Authentication is enforced above, so MCP's localhost-only DNS-rebinding
# defaults are explicitly disabled for this server-to-server endpoint.
mcp_asgi = mcp.streamable_http_app(
    stateless_http=True,
    transport_security=TransportSecuritySettings(
        enable_dns_rebinding_protection=False
    ),
)
app = BearerTokenMiddleware(mcp_asgi)
