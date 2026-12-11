from __future__ import annotations

from typing import Any

from aiohttp import web
from homeassistant.components.http import HomeAssistantView
from homeassistant.config_entries import SOURCE_INTEGRATION_DISCOVERY, ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.typing import ConfigType

DOMAIN = "ha_axi_probe"


class ProbeExternalCallbackView(HomeAssistantView):
    url = "/api/ha_axi_probe/callback/{flow_id}"
    name = "api:ha_axi_probe:callback"
    requires_auth = False

    async def get(self, request: web.Request, flow_id: str) -> web.Response:
        hass: HomeAssistant = request.app["hass"]
        store = hass.data.setdefault(DOMAIN, {})
        completed: set[str] = store.setdefault("external_completed", set())
        completed.add(flow_id)
        return web.json_response({"ok": True, "flow_id": flow_id})


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    conf = config.get(DOMAIN, {})
    callback_base = conf.get("callback_base", "http://127.0.0.1:8123")
    hass.data[DOMAIN] = {
        "callback_base": callback_base,
        "external_completed": set(),
    }
    hass.http.register_view(ProbeExternalCallbackView())

    discovery_seeds: list[dict[str, Any]] = [
        {
            "kind": "discovery_ignorable",
            "unique_id": "probe_disc_ignorable_1",
            "name": "Probe Ignorable",
        },
        {
            "kind": "discovery_no_uid",
            "name": "Probe No UID",
        },
        {
            "kind": "discovery_resumable",
            "unique_id": "probe_disc_resumable_1",
            "name": "Probe Resumable",
        },
    ]
    for seed in discovery_seeds:
        hass.async_create_task(
            hass.config_entries.flow.async_init(
                DOMAIN,
                context={"source": SOURCE_INTEGRATION_DISCOVERY},
                data=seed,
            )
        )
    return True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    return True
