"""Memory & Skill Board — agent half.

Registers no tools and no hooks on purpose: the board's backend is the
dashboard API (dashboard/plugin_api.py, mounted by the web server) and its
UI is the desktop half (desktop/plugin.js). This module exists so the plugin
loader admits the package cleanly; the bot's tool surface stays untouched.
"""


def register(ctx):
    """No agent-side registrations. See the module docstring."""
    return None