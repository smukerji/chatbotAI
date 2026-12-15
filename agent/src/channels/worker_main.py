"""Process entry point for the channel worker (WhatsApp/Telegram turns).

Run alongside the API: ``python -m src.channels.worker_main``. The API only
acknowledges webhooks and queues them; this process runs the agent and replies.
"""

from __future__ import annotations

import asyncio
import selectors
import sys

from fastapi import FastAPI

from src.channels.worker import run_channel_worker
from src.main import lifespan


async def _main() -> None:
    app = FastAPI()
    async with lifespan(app):
        await run_channel_worker(app.state.agent_runtime)


if __name__ == "__main__":
    if sys.platform == "win32":
        # psycopg's async mode cannot run on Windows' default Proactor loop.
        asyncio.run(
            _main(), loop_factory=lambda: asyncio.SelectorEventLoop(selectors.SelectSelector())
        )
    else:
        asyncio.run(_main())
