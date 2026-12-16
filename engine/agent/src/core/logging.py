"""structlog setup — pretty console output locally, JSON lines everywhere else."""

from __future__ import annotations

import logging

import structlog
from rich.console import Console
from rich.panel import Panel

from src.core.config import Environment, get_app_settings

# Read top-to-bottom on a dev console line, in priority order: what queue/task
# this is, which job, why it's failing/retrying, then everything else. Any
# key not listed here still prints (via ConsoleRenderer's default formatter)
# in whatever order _reorder_event_dict left it in — this only promotes the
# handful of keys that answer "why did this retry" without hunting across an
# 80-column line for them.
_PRIORITY_KEYS = (
    "queue",
    "task",
    "task_id",
    "scribe_session_id",
    "chunk_sequence",
    "attempt",
    "retries_left",
    "max_retries",
    "retryable",
    "error_code",
    "error_type",
    "error",
    "countdown_seconds",
)


def _reorder_event_dict(
    _logger: object, _method_name: str, event_dict: structlog.types.EventDict
) -> structlog.types.EventDict:
    """Local-console-only processor: move _PRIORITY_KEYS to the front of the
    dict, preserving their relative order, so ConsoleRenderer (run with
    sort_keys=False so it doesn't undo this) prints "why" before the noise —
    e.g. `queue=... task=... attempt=2 retries_left=1 error=RateLimitError`
    right after the event name, instead of alphabetically buried mid-line."""
    ordered = {key: event_dict.pop(key) for key in _PRIORITY_KEYS if key in event_dict}
    ordered.update(event_dict)
    return ordered


# Every level gets boxed — see _box_attention_lines below. Each level gets
# its own border color so severity is readable from the border alone without
# reading the title text.
_BOX_BORDER_STYLE_BY_LEVEL = {
    "debug": "bright_black",
    "info": "green",
    "warning": "yellow",
    "error": "red",
    "critical": "bold red",
    "exception": "red",
}
_DEFAULT_BOX_BORDER_STYLE = "cyan"

# Deliberately does NOT pass width= — let rich auto-detect the real
# terminal's column count via os.get_terminal_size() (both
# configure_logging's `uv run fastapi dev` and configure_worker_logging's
# `make dev-summarize-worker` always run attached to a real interactive
# terminal). A hardcoded width here would be wrong in either direction: too
# narrow re-triggers rich wrapping a long `error='...'` value mid-string
# (border cutting through a quoted message); too wide draws box-border
# characters past the terminal's actual column count, which the terminal
# itself then hard-wraps — moving the same "border cuts through content"
# problem to a different spot instead of fixing it. Only when stdout isn't a
# real tty at all (piped, redirected to a file, no controlling terminal —
# NOT the normal `make dev-summarize-worker` case) does rich fall back to a
# width of 80; that narrow case can still wrap a long value, which is
# acceptable since there's no terminal there to look at interactively.
_box_console = Console(force_terminal=True, color_system="truecolor", legacy_windows=False)


def _box_attention_lines(rendered: str, event_dict: structlog.types.EventDict) -> str:
    """Wrap every ConsoleRenderer-produced line in a rich Panel, bordered by
    level (see _BOX_BORDER_STYLE_BY_LEVEL) so severity reads from the border
    color alone. A trailing blank line separates boxes from neighboring
    output so they don't read as touching."""
    level = str(event_dict.get("level", "")).lower()
    with _box_console.capture() as capture:
        _box_console.print(
            Panel(
                rendered,
                title=f"[bold]{level.upper() or 'LOG'}[/]",
                title_align="left",
                border_style=_BOX_BORDER_STYLE_BY_LEVEL.get(level, _DEFAULT_BOX_BORDER_STYLE),
                expand=False,
            )
        )
    return capture.get() + "\n"


# Shared between both configure_* functions below: level/timestamp rendering
# that every log line gets regardless of whether it originated from
# structlog.get_logger(__name__) or from a plain stdlib logging.Logger
# (Celery's own task-lifecycle logger, uvicorn's access logger, ...).
#
# Deliberately does NOT include structlog.processors.format_exc_info. That
# processor eagerly renders any exc_info into a plain traceback.format_exception
# string (no color, no locals) before the renderer ever sees it — which would
# silently short-circuit ConsoleRenderer's own exception_formatter
# (RichTracebackFormatter by default when rich is installed: colored,
# syntax-highlighted, shows local variables at each frame). Local dev wants
# that; JSON/production wants a plain string field instead (rich's ANSI
# styling has no meaning in a log aggregator). So format_exc_info is added
# only in the non-local branch of _environment_processors below, and
# ConsoleRenderer is left to format exc_info itself for local dev.
_SHARED_PROCESSORS: list[structlog.types.Processor] = [
    structlog.contextvars.merge_contextvars,
    structlog.processors.add_log_level,
    structlog.processors.TimeStamper(fmt="iso"),
    structlog.processors.StackInfoRenderer(),
]


class _BoxingConsoleRenderer:
    """Wraps structlog's ConsoleRenderer and pipes its plain rendered line
    through a level-colored rich Panel (see _box_attention_lines). A
    processor chain's last callable must return the final string —
    subclassing/delegating (rather than adding a separate processor after
    ConsoleRenderer) is required because ConsoleRenderer's return value (a
    str) can't be handed to another EventDict-shaped processor. level is
    read out before delegating, since ConsoleRenderer pops it off event_dict
    as part of its own column rendering."""

    def __init__(self, console_renderer: structlog.dev.ConsoleRenderer) -> None:
        self._console_renderer = console_renderer

    def __call__(
        self, logger: object, method_name: str, event_dict: structlog.types.EventDict
    ) -> str:
        level = event_dict.get("level")
        rendered = self._console_renderer(logger, method_name, event_dict)
        return _box_attention_lines(rendered, {"level": level})


def _renderer() -> structlog.types.Processor:
    if get_app_settings().ENVIRONMENT is Environment.LOCAL:
        # exception_formatter defaults to RichTracebackFormatter (colored,
        # syntax-highlighted) whenever rich is importable — see
        # _SHARED_PROCESSORS' docstring above for why exc_info must still be
        # present in the event dict at this point.
        #
        # show_locals=False deliberately overrides that default. This is a
        # clinic app — frames along the scribe transcribe/summarize paths
        # hold raw patient audio bytes and transcript content as local
        # variables (e.g. `normalized`/`audio` in _transcribe_chunk_async,
        # ORM session rows), and RichTracebackFormatter's default is
        # show_locals=True. Never let an unhandled exception dump that into
        # even a local terminal — the traceback's file/line/exception
        # message is still exactly as detailed, just without variable
        # contents.
        #
        # _BoxingConsoleRenderer wraps the result: warning/error/exception
        # lines get boxed (see _BOXED_LEVELS), routine info lines pass
        # through unchanged.
        return _BoxingConsoleRenderer(
            structlog.dev.ConsoleRenderer(
                sort_keys=False,
                exception_formatter=structlog.dev.RichTracebackFormatter(show_locals=False),
            )
        )
    return structlog.processors.JSONRenderer()


def _environment_processors() -> list[structlog.types.Processor]:
    if get_app_settings().ENVIRONMENT is Environment.LOCAL:
        return [_reorder_event_dict]
    return [structlog.processors.format_exc_info]


def configure_logging(log_level: str) -> None:
    """Call once at startup (FastAPI lifespan). Modules then use
    structlog.get_logger(__name__). See configure_worker_logging for the
    Celery-process variant — this one is standalone structlog, fine for a
    process that owns its own log output, but leaves any stdlib-originated
    log line (not applicable here — the API process has none of Celery's
    own task-lifecycle logging) unformatted."""
    structlog.configure(
        processors=[*_SHARED_PROCESSORS, *_environment_processors(), _renderer()],
        wrapper_class=structlog.make_filtering_bound_logger(
            logging.getLevelNamesMapping()[log_level.upper()]
        ),
        cache_logger_on_first_use=True,
    )


def configure_worker_logging(log_level: str) -> None:
    """Celery worker variant of configure_logging. Connect to
    celery.signals.setup_logging (see services/celery_app.py) — connecting
    anything to that signal tells Celery to skip its own logging setup
    entirely, so this owns it completely instead of the two fighting each
    other.

    Without this, a Celery worker never calls configure_logging at all:
    structlog.get_logger(__name__) then falls back to its own unconfigured
    default renderer (own timestamp, own formatting) printed directly to
    stdout, completely independent of Celery's own task-lifecycle logger
    ("Task X received/succeeded", retry messages), which prints through
    stdlib logging with Celery's own [timestamp: LEVEL/ProcessName]
    formatter. Two independent pipelines side by side in the same
    terminal — this app's own structured logs (scribe_task_started,
    scribe_chunk_attempt_failed, ...) end up with a redundant SECOND
    timestamp nested inside Celery's wrapper, and Celery's own lines carry
    no structured context at all. Routing everything through
    structlog.stdlib.ProcessorFormatter as one shared root handler fixes
    both: our own logs and Celery's built-in ones render through the exact
    same formatter, one timestamp, one format, real JSON in non-local
    environments instead of an ad-hoc mix."""
    structlog.configure(
        processors=[*_SHARED_PROCESSORS, structlog.stdlib.ProcessorFormatter.wrap_for_formatter],
        wrapper_class=structlog.make_filtering_bound_logger(
            logging.getLevelNamesMapping()[log_level.upper()]
        ),
        logger_factory=structlog.stdlib.LoggerFactory(),
        cache_logger_on_first_use=True,
    )

    formatter = structlog.stdlib.ProcessorFormatter(
        # Applied only to log records that did NOT come from a
        # structlog.get_logger() call (i.e. Celery's own logger, or a
        # third-party stdlib logger like openai._base_client's own retry
        # messages) — gives them the same level/timestamp/exception
        # processing our own logs already got via _SHARED_PROCESSORS above.
        foreign_pre_chain=_SHARED_PROCESSORS,
        processors=[
            structlog.stdlib.ProcessorFormatter.remove_processors_meta,
            *_environment_processors(),
            _renderer(),
        ],
    )
    handler = logging.StreamHandler()
    handler.setFormatter(formatter)
    root_logger = logging.getLogger()
    root_logger.handlers = [handler]
    root_logger.setLevel(log_level.upper())
