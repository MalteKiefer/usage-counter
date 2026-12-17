"""Compatibility imports for the separate external backup reader shipped through 5.4."""

from .storage_config import REGION, Vault, jobs, target, valid_bucket, valid_prefix

__all__ = ["REGION", "Vault", "jobs", "target", "valid_bucket", "valid_prefix"]
