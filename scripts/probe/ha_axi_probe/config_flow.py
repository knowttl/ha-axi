from __future__ import annotations

import asyncio
from typing import Any

import voluptuous as vol
from homeassistant.config_entries import (
    SOURCE_INTEGRATION_DISCOVERY,
    ConfigEntry,
    ConfigFlow,
    ConfigFlowResult,
    ConfigSubentryFlow,
    FlowType,
    SubentryFlowResult,
)
from homeassistant.components.http import current_request
from homeassistant.core import callback
from homeassistant.helpers.selector import (
    TextSelector,
    TextSelectorConfig,
    TextSelectorType,
)

from . import DOMAIN


class HaAxiProbeConfigFlow(ConfigFlow, domain=DOMAIN):
    VERSION = 1

    def __init__(self) -> None:
        self._data: dict[str, Any] = {}
        self._progress_task: asyncio.Task[None] | None = None
        self._discovery_name: str = "Discovered Probe"

    @classmethod
    @callback
    def async_get_supported_subentry_types(
        cls, config_entry: ConfigEntry
    ) -> dict[str, type[ConfigSubentryFlow]]:
        return {"item": HaAxiProbeSubentryFlow}

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        if user_input is not None:
            self._data = dict(user_input)
            return await self.async_step_progress_work()

        schema = vol.Schema(
            {
                vol.Required("name", default="Probe Entry"): str,
                vol.Required("api_key"): TextSelector(
                    TextSelectorConfig(type=TextSelectorType.PASSWORD)
                ),
                vol.Required("token_secret"): TextSelector(
                    TextSelectorConfig(type=TextSelectorType.PASSWORD)
                ),
                vol.Optional("chain_next", default=False): bool,
            }
        )
        return self.async_show_form(step_id="user", data_schema=schema)

    async def _run_progress_work(self) -> None:
        await asyncio.sleep(0.15)

    async def async_step_progress_work(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        if self._progress_task is None:
            self._progress_task = self.hass.async_create_task(self._run_progress_work())
        if not self._progress_task.done():
            return self.async_show_progress(
                step_id="progress_work",
                progress_action="preparing",
                progress_task=self._progress_task,
            )
        return self.async_show_progress_done(next_step_id="external_auth")

    async def async_step_external_auth(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        store = self.hass.data.get(DOMAIN, {})
        completed: set[str] = store.get("external_completed", set())
        if self.flow_id in completed:
            return self.async_external_step_done(next_step_id="external_finish")
        req = current_request.get()
        base = f"http://{req.host}" if req is not None else store.get("callback_base", "http://127.0.0.1:8123")
        state = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJoYV9heGlfcHJvYmVfc3RhdGUifQ.c2lnbmF0dXJl"
        url = f"{base}/api/ha_axi_probe/callback/{self.flow_id}?state={state}"
        return self.async_external_step(step_id="external_auth", url=url)

    async def async_step_external_finish(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        next_flow: tuple[FlowType, str] | None = None
        if self._data.get("chain_next"):
            chained = await self.hass.config_entries.flow.async_init(
                DOMAIN,
                context={"source": SOURCE_INTEGRATION_DISCOVERY},
                data={
                    "kind": "chained_followup",
                    "unique_id": f"probe_chained_{self.flow_id}",
                    "name": "Probe Chained Followup",
                },
            )
            next_flow = (FlowType.CONFIG_FLOW, chained["flow_id"])
        return self.async_create_entry(
            title=str(self._data.get("name", "Probe Entry")),
            data={"name": str(self._data.get("name", "Probe Entry"))},
            next_flow=next_flow,
        )

    async def async_step_reconfigure(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        if user_input is not None:
            return self.async_update_reload_and_abort(
                self._get_reconfigure_entry(),
                data_updates={"label": user_input["label"]},
            )
        return self.async_show_form(
            step_id="reconfigure",
            data_schema=vol.Schema({vol.Required("label", default="updated"): str}),
        )

    async def async_step_integration_discovery(
        self, discovery_info: dict[str, Any]
    ) -> ConfigFlowResult:
        unique_id = discovery_info.get("unique_id")
        if isinstance(unique_id, str) and unique_id:
            await self.async_set_unique_id(unique_id)
            self._abort_if_unique_id_configured()
        name = str(discovery_info.get("name", "Discovered Probe"))
        self._discovery_name = name
        self.context["title_placeholders"] = {"name": name}
        return await self.async_step_discovery_confirm()

    async def async_step_discovery_confirm(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        if user_input is not None:
            return self.async_create_entry(
                title=self._discovery_name,
                data={"name": self._discovery_name},
            )
        return self.async_show_form(
            step_id="discovery_confirm",
            data_schema=vol.Schema({}),
        )


class HaAxiProbeSubentryFlow(ConfigSubentryFlow):
    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> SubentryFlowResult:
        if user_input is not None:
            return self.async_create_entry(
                title=user_input["name"],
                data={"name": user_input["name"]},
            )
        return self.async_show_form(
            step_id="user",
            data_schema=vol.Schema({vol.Required("name", default="Sub Item"): str}),
        )

    async def async_step_reconfigure(
        self, user_input: dict[str, Any] | None = None
    ) -> SubentryFlowResult:
        if user_input is not None:
            return self.async_update_and_abort(
                self._get_entry(),
                self._get_reconfigure_subentry(),
                title=user_input["name"],
                data_updates={"name": user_input["name"]},
            )
        return self.async_show_form(
            step_id="reconfigure",
            data_schema=vol.Schema({vol.Required("name", default="Sub Item Renamed"): str}),
        )
