from __future__ import annotations

from fastapi import APIRouter

from src.api.routes import (
    admin_users,
    auth,
    channel_webhooks,
    channels,
    chat,
    connector_catalog,
    connectors,
    customers,
    domain_admin,
    domain_catalog_connections,
    domain_config,
    domain_deployment,
    domains,
    engine,
    health,
    llm_catalog,
    memory,
    observability,
    owner_auth,
    owner_onboarding,
    owner_outbound,
    plugin_admin,
    public_agents,
    sessions,
    subagent_proposals,
)

api_router = APIRouter()
api_router.include_router(health.router)
api_router.include_router(chat.router)
api_router.include_router(channels.router)
api_router.include_router(channel_webhooks.router)
api_router.include_router(auth.router)
api_router.include_router(admin_users.router)
api_router.include_router(domains.router)
api_router.include_router(domain_config.router)
api_router.include_router(domain_deployment.router)
api_router.include_router(domain_catalog_connections.router)
api_router.include_router(llm_catalog.router)
api_router.include_router(memory.router)
api_router.include_router(sessions.router)
api_router.include_router(observability.router)
api_router.include_router(connector_catalog.router)
api_router.include_router(connectors.router)
api_router.include_router(plugin_admin.router)
api_router.include_router(public_agents.router)
api_router.include_router(domain_admin.router)
api_router.include_router(subagent_proposals.router)
api_router.include_router(owner_auth.router)
api_router.include_router(owner_onboarding.router)
api_router.include_router(owner_outbound.router)
api_router.include_router(engine.router)
api_router.include_router(customers.router)
