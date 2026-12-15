# Build stage: resolve deps with uv into /opt/venv, no dev group.
FROM ghcr.io/astral-sh/uv:python3.13-bookworm-slim AS builder

ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PROJECT_ENVIRONMENT=/opt/venv
WORKDIR /app

COPY uv.lock pyproject.toml ./
RUN uv sync --frozen --no-install-project --no-dev --no-cache

COPY . /app
RUN uv sync --frozen --no-dev --no-cache

# Runtime stage: slim image, venv copied over, non-root user.
FROM python:3.13-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends curl ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home appuser

WORKDIR /app
COPY --from=builder --chown=appuser:appuser /opt/venv /opt/venv
COPY --from=builder --chown=appuser:appuser /app /app
RUN chown appuser:appuser /app
ENV PATH="/opt/venv/bin:$PATH"
USER appuser

EXPOSE 8100
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
    CMD curl -sf http://localhost:8100/api/v1/health || exit 1

CMD ["fastapi", "run", "--port", "8100", "--workers", "4", "src/main.py"]
