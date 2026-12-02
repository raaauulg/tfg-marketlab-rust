"""Minimal stand-in for the mlfilter common harness, for self-contained GPU batch jobs.

Same public names as the subset of `mlfcommon` that the track1-deep training code uses (events constants, data
loading / context matrices, purged folds and the offline policy evaluator). Constants are copied verbatim from the
harness and checked against it by tests/test_shim.py. No xover dependency.
"""
from .events import BASES, CTX_F32, CTX_F64, EXTRA, FEATURES, VECTOR  # noqa: F401
