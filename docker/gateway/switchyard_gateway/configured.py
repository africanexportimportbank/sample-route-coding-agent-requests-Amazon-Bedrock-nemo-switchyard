"""The routing plugin object LiteLLM imports by dotted path at proxy start.

Reference it from litellm.yaml in both places:
  router_settings.plugins:     switchyard_gateway.configured.ROUTING_PLUGIN
  litellm_settings.callbacks:  switchyard_gateway.configured.ROUTING_PLUGIN

SWITCHYARD_LITELLM_CONFIG names the profile's switchyard.toml. Invalid TOML
fails here, at proxy start, before any request is served.

Loading this module also applies the managed Admin UI switches
(GATEWAY_UI_SETTINGS, see ui_settings.py). A malformed value fails here too.
It also installs the model list rule of model_listing.py, the local token
estimate of token_counting.py, and the agent-trace rule of lens.py.
"""

import os

from switchyard_litellm.configuration.loader import load_routing_plugin_from_environment

from . import lens, model_listing, token_counting, ui_settings
from .plugin import MultiCandidateRouting

ROUTING_PLUGIN = MultiCandidateRouting(load_routing_plugin_from_environment())
ui_settings.schedule(os.environ)
model_listing.install()
token_counting.install()
lens.install()
