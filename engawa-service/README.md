# Tea Engawa service

This is a separate Python/ASGI deployment for the upstream
[engawa-mcp](https://github.com/tsuru0805/engawa-mcp) project.

- MCP endpoint: `/mcp` (Streamable HTTP)
- The original 15 Engawa tools are imported from the upstream package.
- All HTTP requests require `Authorization: Bearer $ENGAWA_ACCESS_TOKEN`.
- Set `ENGAWA_ACCESS_TOKEN` in the Vercel project before exposing the service.
- `ENGAWA_TZ_OFFSET=8` makes date-based tools use China Standard Time.
- `ENGAWA_LAT` and `ENGAWA_LON` should be set to the preferred observing location.
- `ENGAWA_REMEMBER_READS=0` disables the upstream local read-history file.

## Persistence note

Vercel Functions are stateless. The upstream package stores its custom shelf,
hobby list, install seed, and reading history on the local filesystem. Those
writes are not durable across function instances or deployments. Do not rely
on shelf/hobby edits or read-history deduplication in this first deployment.
A later adapter should move those records to durable storage before enabling
persistent personalization. The existing tea memory database is not modified.

The upstream package is MIT-licensed; see its repository for the license.
