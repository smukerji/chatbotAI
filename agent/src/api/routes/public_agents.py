"""Route facade for public-agent management and invite-gated chat."""

from fastapi import APIRouter

from src.api.public_agents import admin, guest

router = APIRouter(prefix="/public-agents", tags=["public-agents"])
router.include_router(admin.router)
router.include_router(guest.router)
