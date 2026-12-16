"""Structured content blocks — typed, renderable pieces of an agent reply
beyond plain markdown text, e.g. a booking confirmation as structured data
a frontend can render as a card rather than parsing it back out of prose.

Blocks are whole units, never streamed partially: a half-formed JSON card
isn't renderable, so a block only ever appears in an SSE `content_block`
event (or ChatResponse.content_blocks) once fully formed — unlike reply text,
which streams token-by-token via `token` events.

Extraction (src/agents/content_extraction.py) derives blocks from a
completed turn's tool results — e.g. a successful create_booking/
update_booking call becomes a `booking_card` block — not from freeform model
output, so a block's structured `data` is exactly what the tool actually
returned, never something the model could hallucinate into a block shape.
"""

from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import BaseModel, Field


class TextBlock(BaseModel):
    type: Literal["text"] = "text"
    text: str


class TableBlock(BaseModel):
    type: Literal["table"] = "table"
    title: str | None = None
    columns: list[str]
    rows: list[list[str]]


class BookingCardBlock(BaseModel):
    type: Literal["booking_card"] = "booking_card"
    booking_id: str
    status: str | None = None
    data: dict[str, Any]
    """The raw booking fields as returned by the clinic backend (date, slot,
    doctor, etc.) — passed through as-is rather than re-shaped, since the
    frontend already knows the clinic domain's booking field names."""


ContentBlock = Annotated[
    TextBlock | TableBlock | BookingCardBlock,
    Field(discriminator="type"),
]
