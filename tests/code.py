from dataclasses import dataclass
from typing import Iterable


@dataclass
class ParcelRecord:
    parcel_id: str
    acreage: float
    assessed_value: float


def summarize_parcels(records: Iterable[ParcelRecord], min_acres: float = 50.0) -> dict[str, float]:
    """Filter parcels meeting the minimum acreage threshold and compute value metrics."""
    qualifying = [r for r in records if r.acreage >= min_acres]
    if not qualifying:
        return {"count": 0, "total_acres": 0.0, "weighted_value_per_acre": 0.0}

    [CURSOR]

    return {
        "count": len(qualifying),
        "total_acres": round(total_acres, 2),
        "weighted_value_per_acre": round(weighted_value_per_acre, 2),
    }