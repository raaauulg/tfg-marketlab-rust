"""Registries: strategies and environments by name, so configs (YAML) and a dashboard can build them by spec."""
from __future__ import annotations

STRATEGIES: dict = {}
ENVIRONMENTS: dict = {}


def register_strategy(name: str):
    """Class decorator: registers a Strategy subclass under `name` (also sets `cls.name`)."""
    def deco(cls):
        if name in STRATEGIES:
            raise ValueError(f"strategy {name} registered twice")
        cls.name = name
        STRATEGIES[name] = cls
        return cls
    return deco


def register_env(name: str):
    """Class decorator: registers an Environment subclass under `name`."""
    def deco(cls):
        ENVIRONMENTS[name] = cls
        return cls
    return deco


def make_strategy(spec: dict):
    """spec = {"name": ..., "params": {...}}"""
    import xover.strategies  # noqa: F401  (registers the built-in strategies)
    cls = STRATEGIES[spec["name"]]
    return cls(**spec.get("params", {}))
